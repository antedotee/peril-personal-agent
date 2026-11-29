/**
 * How to leave a mailing list, read from the message's own headers. A one-click POST
 * (RFC 8058) goes to a URL the sender chose, so Peril uses it only when Google's DKIM check
 * passed for the sender's domain and the signature covers the List-Unsubscribe header.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { checkPublicTarget, type Lookup } from "@peril/core";

export type UnsubMethod =
  | { kind: "one_click"; url: string }
  | { kind: "mailto"; to: string; subject: string; body: string }
  | { kind: "link"; url: string }
  | { kind: "none" };

export type Header = { name: string; value: string };

function header(headers: readonly Header[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name)?.value;
}

/** The domains Google's own Authentication-Results says passed DKIM. Headers added further down by anyone else are ignored. */
export function dkimPassDomains(headers: readonly Header[]): string[] {
  const google = headers.find((h) => h.name.toLowerCase() === "authentication-results" && /^\s*mx\.google\.com\s*;/i.test(h.value));
  if (!google) return [];
  return [...google.value.matchAll(/dkim=pass\s+header\.(?:i|d)=@?([^\s;]+)/gi)].map((m) => m[1]!.toLowerCase());
}

function signedHeaders(headers: readonly Header[], domain: string): string[] {
  for (const h of headers) {
    if (h.name.toLowerCase() !== "dkim-signature") continue;
    const d = h.value.match(/\bd=([^;\s]+)/)?.[1]?.toLowerCase();
    if (d !== domain) continue;
    return (h.value.match(/\bh=([^;]+)/)?.[1] ?? "").split(":").map((s) => s.trim().toLowerCase());
  }
  return [];
}

function aligned(fromDomain: string, dkimDomain: string): boolean {
  return fromDomain === dkimDomain || fromDomain.endsWith(`.${dkimDomain}`) || dkimDomain.endsWith(`.${fromDomain}`);
}

export function unsubMethod(headers: readonly Header[], fromAddress: string): UnsubMethod {
  const raw = header(headers, "list-unsubscribe");
  if (!raw) return { kind: "none" };
  const targets = [...raw.matchAll(/<([^>]+)>/g)].map((m) => m[1]!.trim());
  const https = targets.find((t) => /^https:\/\//i.test(t));
  const mailto = targets.find((t) => /^mailto:/i.test(t));
  const oneClick = /List-Unsubscribe=One-Click/i.test(header(headers, "list-unsubscribe-post") ?? "");
  const fromDomain = fromAddress.split("@")[1]?.toLowerCase() ?? "";
  const trusted = dkimPassDomains(headers).some((d) => aligned(fromDomain, d) && signedHeaders(headers, d).includes("list-unsubscribe"));
  if (https && oneClick && trusted) return { kind: "one_click", url: https };
  if (mailto) {
    const url = new URL(mailto);
    return { kind: "mailto", to: decodeURIComponent(url.pathname), subject: url.searchParams.get("subject") ?? "unsubscribe", body: url.searchParams.get("body") ?? "unsubscribe" };
  }
  if (https) return { kind: "link", url: https };
  return { kind: "none" };
}

export function methodWords(m: UnsubMethod): string {
  return m.kind === "one_click" ? "one-click" : m.kind === "mailto" ? `by email to ${m.to}` : m.kind === "link" ? "needs a click on their site" : "no unsubscribe link";
}

/** POST `List-Unsubscribe=One-Click` to a public address only. No cookies, no redirects followed. */
export async function oneClick(url: string, opts: { fetchImpl?: typeof fetch; lookup?: Lookup } = {}): Promise<{ ok: boolean; detail: string }> {
  const check = await checkPublicTarget(url, opts.lookup);
  if (!check.ok) return { ok: false, detail: check.reason };
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    return { ok: res.status < 400, detail: `HTTP ${res.status}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export type SenderOutcome = "done" | "needs_browser" | "no_link" | "failed";

export interface UnsubSender {
  address: string;
  name: string;
  method: UnsubMethod;
  outcome?: SenderOutcome;
  detail?: string;
}

export interface UnsubPlan {
  id: string;
  senders: UnsubSender[];
  /** A mail plan that archives these senders' inbox mail, applied with this plan. */
  archivePlanId?: string;
  summary: string;
  state: "planned" | "applied";
  createdAt: string;
}

interface Row {
  id: string;
  senders: string;
  archive_plan_id: string | null;
  summary: string;
  state: "planned" | "applied";
  created_at: string;
}

export class UnsubPlanStore {
  private readonly db: Database;

  constructor(opts: { path: string }) {
    this.db = new Database(opts.path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS unsub_plans (id TEXT PRIMARY KEY, senders TEXT NOT NULL, archive_plan_id TEXT, summary TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL)");
    this.db.exec("CREATE TABLE IF NOT EXISTS unsubscribed (address TEXT PRIMARY KEY, method TEXT NOT NULL, at TEXT NOT NULL)");
  }

  create(plan: Omit<UnsubPlan, "id" | "state" | "createdAt">, now = new Date()): UnsubPlan {
    const id = `u_${randomBytes(3).toString("hex")}`;
    this.db.query("INSERT INTO unsub_plans (id, senders, archive_plan_id, summary, state, created_at) VALUES (?, ?, ?, ?, 'planned', ?)").run(id, JSON.stringify(plan.senders), plan.archivePlanId ?? null, plan.summary, now.toISOString());
    return this.get(id)!;
  }

  get(id: string): UnsubPlan | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM unsub_plans WHERE id = ?").get(id.trim());
    if (!row) return undefined;
    return { id: row.id, senders: JSON.parse(row.senders) as UnsubSender[], ...(row.archive_plan_id ? { archivePlanId: row.archive_plan_id } : {}), summary: row.summary, state: row.state, createdAt: row.created_at };
  }

  /** Save each sender's outcome as it lands, so a retry after a crash skips the ones already done. */
  saveSenders(id: string, senders: readonly UnsubSender[]): void {
    this.db.query("UPDATE unsub_plans SET senders = ? WHERE id = ?").run(JSON.stringify(senders), id);
  }

  markApplied(id: string): void {
    this.db.query("UPDATE unsub_plans SET state = 'applied' WHERE id = ?").run(id);
  }

  recordUnsubscribed(address: string, method: string, now = new Date()): void {
    this.db.query("INSERT OR REPLACE INTO unsubscribed (address, method, at) VALUES (?, ?, ?)").run(address, method, now.toISOString());
  }

  unsubscribed(): Array<{ address: string; method: string; at: string }> {
    return this.db.query<{ address: string; method: string; at: string }, []>("SELECT address, method, at FROM unsubscribed ORDER BY at DESC").all();
  }
}

/**
 * Kartik's ledger: subscriptions, bills, renewals, deadlines, bookings, to-dos and dates worth
 * remembering, each with an amount and a due day when known. Kiro fills it from mail
 * (`money_scan` finds the candidates in code) and from what Kartik says. Reminders come
 * from plain code in the morning brief, so a due date costs no extra model call.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import { defineTool, textResult, wrapUntrusted, type RegisteredTool } from "@peril/core";
import type { MailApi, MessageRow } from "@peril/tools-mcp";

export const LEDGER_KINDS = ["subscription", "bill", "renewal", "deadline", "booking", "order", "occasion", "todo"] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];
export const EVERY = ["week", "month", "quarter", "year"] as const;
export type Every = (typeof EVERY)[number];
export type LedgerStatus = "open" | "done" | "dismissed";

export interface LedgerItem {
  id: string;
  kind: LedgerKind;
  title: string;
  merchant: string;
  amount?: number;
  currency?: string;
  /** Local calendar day, YYYY-MM-DD. */
  due?: string;
  every?: Every;
  status: LedgerStatus;
  source: string;
  note?: string;
  updatedAt: string;
}

/** Rows written by a session that had read an email or a page are outside text until Kartik confirms them. */
export function fromOutside(item: Pick<LedgerItem, "source">): boolean {
  return item.source.startsWith("outside:");
}

/** Days before the due day that the brief starts mentioning an item. */
const LEAD_DAYS: Readonly<Record<LedgerKind, number>> = { subscription: 3, renewal: 5, bill: 3, deadline: 3, booking: 1, order: 1, occasion: 7, todo: 1 };
/** An open to-do untouched this long is "stalled" for the weekly review. */
export const STALLED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function dayIn(tz: string, d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/**
 * The next due day. `anchor` is the day of the month the item is really due, so a bill due on
 * the 31st lands on 28 Feb and then on 31 Mar again, instead of drifting to the 28th.
 */
export function addEvery(day: string, every: Every, anchor?: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  if (every === "week") return new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10);
  const months = every === "month" ? 1 : every === "quarter" ? 3 : 12;
  const want = anchor ?? d;
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(want, last))).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function money(amount: number | undefined, currency: string | undefined): string {
  if (amount === undefined) return "";
  const c = (currency ?? "INR").toUpperCase();
  const n = amount.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return c === "INR" ? `₹${n}` : c === "USD" ? `$${n}` : `${n} ${c}`;
}

function shortDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}

export class LedgerStore {
  private readonly db: Database;
  constructor(opts: { path: string; now?: () => Date }) {
    this.now = opts.now ?? (() => new Date());
    this.db = new Database(opts.path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS ledger (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, merchant TEXT NOT NULL, amount REAL, currency TEXT,
      due TEXT, every TEXT, status TEXT NOT NULL, source TEXT NOT NULL, note TEXT, updated_at TEXT NOT NULL, reminded TEXT)`);
    const columns = (this.db.query("PRAGMA table_info(ledger)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes("anchor")) this.db.exec("ALTER TABLE ledger ADD COLUMN anchor INTEGER");
  }
  private readonly now: () => Date;

  private row(r: Record<string, unknown>): LedgerItem {
    return {
      id: String(r.id),
      kind: r.kind as LedgerKind,
      title: String(r.title),
      merchant: String(r.merchant),
      ...(r.amount !== null && r.amount !== undefined ? { amount: Number(r.amount) } : {}),
      ...(r.currency ? { currency: String(r.currency) } : {}),
      ...(r.due ? { due: String(r.due) } : {}),
      ...(r.every ? { every: r.every as Every } : {}),
      status: r.status as LedgerStatus,
      source: String(r.source),
      ...(r.note ? { note: String(r.note) } : {}),
      updatedAt: String(r.updated_at),
    };
  }

  private anchorOf(id: string): number | undefined {
    const r = this.db.query("SELECT anchor FROM ledger WHERE id = ?").get(id) as { anchor: number | null } | null;
    return r?.anchor ?? undefined;
  }

  get(id: string): LedgerItem | undefined {
    const r = this.db.query("SELECT * FROM ledger WHERE id = ?").get(id) as Record<string, unknown> | null;
    return r ? this.row(r) : undefined;
  }

  list(opts: { status?: LedgerStatus | "any"; kind?: LedgerKind } = {}): LedgerItem[] {
    const rows = this.db.query("SELECT * FROM ledger ORDER BY COALESCE(due, '9999') , title").all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.row(r)).filter((i) => (opts.status === "any" ? true : i.status === (opts.status ?? "open")) && (!opts.kind || i.kind === opts.kind));
  }

  /**
   * One open row per thing: the same kind and merchant (and, for one-off items, the same due
   * day) updates the row instead of adding a second copy that later disagrees with it.
   */
  upsert(input: Omit<LedgerItem, "id" | "status" | "updatedAt">): { item: LedgerItem; created: boolean } {
    const merchant = input.merchant.trim() || input.title.trim();
    const recurring = Boolean(input.every) || input.kind === "subscription" || input.kind === "occasion";
    const existing = this.list().find(
      (i) => i.kind === input.kind && i.merchant.toLowerCase() === merchant.toLowerCase() && i.title.toLowerCase() === input.title.trim().toLowerCase() && (recurring || i.due === input.due),
    );
    const at = this.now().toISOString();
    const anchor = input.due ? Number(input.due.slice(8, 10)) : null;
    if (existing) {
      if (anchor) this.db.query("UPDATE ledger SET anchor = ? WHERE id = ?").run(anchor, existing.id);
      this.db
        .query("UPDATE ledger SET title = ?, amount = ?, currency = ?, due = ?, every = ?, source = ?, note = ?, updated_at = ?, reminded = CASE WHEN due IS ? THEN reminded ELSE NULL END WHERE id = ?")
        .run(input.title.trim(), input.amount ?? existing.amount ?? null, input.currency ?? existing.currency ?? null, input.due ?? existing.due ?? null, input.every ?? existing.every ?? null, input.source, input.note ?? existing.note ?? null, at, input.due ?? existing.due ?? null, existing.id);
      return { item: this.get(existing.id)!, created: false };
    }
    const id = `L${randomBytes(3).toString("hex")}`;
    this.db
      .query("INSERT INTO ledger (id, kind, title, merchant, amount, currency, due, every, status, source, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)")
      .run(id, input.kind, input.title.trim(), merchant, input.amount ?? null, input.currency ?? null, input.due ?? null, input.every ?? null, input.source, input.note ?? null, at);
    if (anchor) this.db.query("UPDATE ledger SET anchor = ? WHERE id = ?").run(anchor, id);
    return { item: this.get(id)!, created: true };
  }

  update(id: string, patch: { status?: LedgerStatus; due?: string; amount?: number; note?: string }): LedgerItem | undefined {
    const item = this.get(id);
    if (!item) return undefined;
    // Paying a recurring item moves it to its next due day instead of closing it.
    if (patch.status === "done" && item.every && item.due && !patch.due) patch = { ...patch, status: "open", due: addEvery(item.due, item.every, this.anchorOf(id)) };
    if (patch.due && patch.due !== item.due && !(patch.status === "open" && item.every)) this.db.query("UPDATE ledger SET anchor = ? WHERE id = ?").run(Number(patch.due.slice(8, 10)), id);
    this.db
      .query("UPDATE ledger SET status = ?, due = ?, amount = ?, note = ?, updated_at = ?, reminded = CASE WHEN due IS ? THEN reminded ELSE NULL END WHERE id = ?")
      .run(patch.status ?? item.status, patch.due ?? item.due ?? null, patch.amount ?? item.amount ?? null, patch.note ?? item.note ?? null, this.now().toISOString(), patch.due ?? item.due ?? null, id);
    return this.get(id);
  }

  /** Open to-dos nobody has touched in STALLED_DAYS, oldest first, for the weekly review. */
  stalled(now: Date = this.now()): LedgerItem[] {
    return this.list({ kind: "todo" })
      .filter((i) => now.getTime() - Date.parse(i.updatedAt) >= STALLED_DAYS * DAY_MS)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  /**
   * What the morning brief should mention today: open items due within their lead time,
   * once per due day. A recurring item whose day has passed rolls to its next day first.
   */
  dueSoon(tz: string, now: Date = this.now()): Array<{ id: string; due: string; line: string }> {
    const today = dayIn(tz, now);
    const out: Array<{ id: string; due: string; line: string }> = [];
    for (const item of this.list()) {
      if (!item.due) continue;
      let due = item.due;
      if (item.every) {
        while (daysBetween(today, due) < 0) due = addEvery(due, item.every, this.anchorOf(item.id));
        if (due !== item.due) this.db.query("UPDATE ledger SET due = ?, reminded = NULL WHERE id = ?").run(due, item.id);
      }
      const left = daysBetween(today, due);
      if (left < 0 || left > LEAD_DAYS[item.kind]) continue;
      const reminded = (this.db.query("SELECT reminded FROM ledger WHERE id = ?").get(item.id) as { reminded: string | null } | null)?.reminded;
      if (reminded === due) continue;
      const when = left === 0 ? "today" : left === 1 ? "tomorrow" : `${shortDay(due)} (${left} days)`;
      const amount = money(item.amount, item.currency);
      const unconfirmed = fromOutside(item) ? " [from an email, not confirmed by Kartik]" : "";
      const line =
        item.kind === "todo"
          ? `${item.id} to-do: ${item.title}, planned for ${when === "today" ? "today" : when}${item.note ? ` (${item.note})` : ""}`
          : `${item.id} ${item.kind}: ${item.title}${amount ? ` ${amount}` : ""}, ${item.kind === "subscription" || item.kind === "renewal" ? "renews" : item.kind === "occasion" ? "on" : "due"} ${when}${item.note ? ` (${item.note})` : ""}${unconfirmed}`;
      out.push({ id: item.id, due, line });
    }
    return out;
  }

  /** Called once a brief that named these items was delivered, so a failed brief leaves them due. */
  markReminded(entries: ReadonlyArray<{ id: string; due: string }>): void {
    for (const e of entries) this.db.query("UPDATE ledger SET reminded = ? WHERE id = ?").run(e.due, e.id);
  }

}

// ---------------------------------------------------------------------------
// Finding money mail in code
// ---------------------------------------------------------------------------

export const MONEY_QUERY =
  'subject:(receipt OR invoice OR bill OR renewal OR renew OR renews OR subscription OR "payment due" OR "due date" OR "auto-debit" OR autopay OR mandate OR "order confirmed" OR "booking confirmed" OR "e-ticket" OR "trial ends" OR expiring OR expires OR premium OR membership) -category:promotions';

const AMOUNT = /(₹|rs\.?|inr|us\$|\$|usd|€|eur)\s?([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/gi;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DUE_WORDS = /\b(due|renew\w*|expir\w*|valid (?:till|until)|ends?|trial ends|next (?:billing|payment|charge)|debited on|auto-?debit on|charged on|check-?in|departure|on)\W{1,3}/i;

function currencyOf(sym: string): string {
  const s = sym.toLowerCase().replace(/\.$/, "");
  return s === "₹" || s === "rs" || s === "inr" ? "INR" : s === "€" || s === "eur" ? "EUR" : "USD";
}

export function amountsIn(text: string): Array<{ amount: number; currency: string }> {
  const out: Array<{ amount: number; currency: string }> = [];
  for (const m of text.matchAll(AMOUNT)) {
    const amount = Number(m[2]!.replace(/,/g, ""));
    if (Number.isFinite(amount) && amount > 0) out.push({ amount, currency: currencyOf(m[1]!) });
  }
  return out;
}

/** Dates written after words like "due", "renews" or "expires", as YYYY-MM-DD. */
export function datesIn(text: string, year: number, today?: string): string[] {
  const out = new Set<string>();
  const pad = (n: number) => String(n).padStart(2, "0");
  const push = (y: number, m: number, d: number) => {
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${y}-${pad(m)}-${pad(d)}`);
  };
  // "renews on 3 Jan", read in December, means next January.
  const pushNoYear = (y: string | undefined, m: number, d: number) => {
    if (y) return push(Number(y), m, d);
    const guess = `${year}-${pad(m)}-${pad(d)}`;
    push(today && daysBetween(today, guess) < -7 ? year + 1 : year, m, d);
  };
  const re = new RegExp(`${DUE_WORDS.source}(?:(\\d{4})-(\\d{2})-(\\d{2})|(\\d{1,2})[\\/.-](\\d{1,2})[\\/.-](\\d{2,4})|(\\d{1,2})(?:st|nd|rd|th)? (${MONTHS.join("|")})[a-z]*,? ?(\\d{4})?|(${MONTHS.join("|")})[a-z]* (\\d{1,2})(?:st|nd|rd|th)?,? ?(\\d{4})?)`, "gi");
  for (const m of text.matchAll(re)) {
    if (m[2]) push(Number(m[2]), Number(m[3]), Number(m[4]));
    else if (m[5]) push(m[7]!.length === 2 ? 2000 + Number(m[7]) : Number(m[7]), Number(m[6]), Number(m[5]));
    else if (m[8]) pushNoYear(m[10], MONTHS.indexOf(m[9]!.slice(0, 3).toLowerCase()) + 1, Number(m[8]));
    else if (m[11]) pushNoYear(m[13], MONTHS.indexOf(m[11]!.slice(0, 3).toLowerCase()) + 1, Number(m[12]));
  }
  return [...out];
}

export interface MoneySender {
  sender: string;
  count: number;
  last: string;
  cadence?: Every;
  /** Charges too scattered for one cadence: likely several plans from one sender. */
  several?: boolean;
  nextExpected?: string;
  amounts: string[];
  dates: string[];
  subjects: string[];
  messageIds: string[];
}

function cadenceOf(days: string[]): Every | "several" | undefined {
  if (days.length < 2) return undefined;
  const sorted = [...new Set(days)].sort();
  const gaps = sorted.slice(1).map((d, i) => daysBetween(sorted[i]!, d));
  if (!gaps.length) return undefined;
  const ranges: Array<[Every, number, number]> = [["week", 5, 9], ["month", 26, 35], ["quarter", 85, 97], ["year", 350, 380]];
  // A cadence counts only when most gaps fit it; a sender that bills several plans has scattered gaps.
  for (const [every, lo, hi] of ranges) if (gaps.filter((g) => g >= lo && g <= hi).length >= Math.ceil(gaps.length * 0.6)) return every;
  return sorted.length >= 6 ? "several" : undefined;
}

/** Group money mail by sender and guess each one's cadence and next charge, in code. */
export function analyzeMoneyMail(rows: readonly MessageRow[], tz: string, now: Date): MoneySender[] {
  const groups = new Map<string, MessageRow[]>();
  for (const r of rows) {
    const key = (r.sender.match(/<([^>]+)>/)?.[1] ?? r.sender).trim().toLowerCase();
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const year = Number(dayIn(tz, now).slice(0, 4));
  const today = dayIn(tz, now);
  const out: MoneySender[] = [];
  for (const [, list] of groups) {
    const days = list.map((r) => dayIn(tz, new Date(r.at))).filter((d) => !d.startsWith("NaN"));
    const last = [...days].sort().at(-1) ?? "";
    const found = cadenceOf(days);
    const cadence = found === "several" ? undefined : found;
    let next = cadence && last ? addEvery(last, cadence) : undefined;
    while (next && cadence && daysBetween(today, next) < 0) next = addEvery(next, cadence);
    const text = list.map((r) => `${r.subject} ${r.preview ?? ""}`).join(" \n ");
    const amounts = [...new Set(amountsIn(text).map((a) => money(a.amount, a.currency)))].slice(0, 4);
    const dates = datesIn(text, year, today).filter((d) => daysBetween(today, d) >= -7).sort().slice(0, 3);
    out.push({
      sender: list[0]!.sender,
      count: list.length,
      last,
      ...(cadence ? { cadence } : {}),
      ...(found === "several" ? { several: true } : {}),
      ...(next ? { nextExpected: next } : {}),
      amounts,
      dates,
      subjects: [...new Set(list.map((r) => r.subject))].slice(0, 2),
      messageIds: list.slice(0, 3).map((r) => r.id),
    });
  }
  return out.sort((a, b) => Number(Boolean(b.cadence || b.several)) - Number(Boolean(a.cadence || a.several)) || b.count - a.count);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const MAX_SCAN = 500;

export function ledgerTools(opts: { store: LedgerStore; mail?: Pick<MailApi, "page">; tz: string; now?: () => Date; isTainted?: (scope: string) => boolean }): RegisteredTool[] {
  const now = opts.now ?? (() => new Date());
  const line = (i: LedgerItem) =>
    `${i.id} | ${i.kind} | ${i.title} | ${i.merchant} | ${money(i.amount, i.currency) || "-"} | ${i.due ?? "no date"}${i.every ? ` every ${i.every}` : ""}${i.status !== "open" ? ` | ${i.status}` : ""}${i.note ? ` | ${i.note}` : ""}`;

  const add = defineTool({
    name: "ledger_add",
    label: "Add to the ledger",
    description:
      "Record a subscription, bill, renewal, deadline, booking, order, occasion (birthday, anniversary) or to-do for Kartik, with amount and due day when known. A to-do is something he means to get done without an exact time (\"sort out my PAN card\", \"call the landlord this week\"); use kind todo, with due only if he gave a day. The same kind and merchant updates the existing row, so call it again to correct one. The morning brief mentions each item a few days before it is due, with no extra work from you.",
    parameters: Type.Object({
      kind: Type.Union(LEDGER_KINDS.map((k) => Type.Literal(k))),
      title: Type.String({ description: "Short, e.g. 'Netflix Premium', 'BESCOM electricity', 'Passport renewal', 'Mom's birthday', 'Fix PAN card name'" }),
      merchant: Type.Optional(Type.String({ description: "Who charges or sent it, e.g. Netflix, BESCOM, IndiGo; for an occasion, the person" })),
      amount: Type.Optional(Type.Number()),
      currency: Type.Optional(Type.String({ description: "ISO code, default INR" })),
      due: Type.Optional(Type.String({ description: "Next due, renewal, departure or occasion day, YYYY-MM-DD in Kartik's time zone" })),
      every: Type.Optional(Type.Union(EVERY.map((e) => Type.Literal(e)))),
      note: Type.Optional(Type.String({ description: "One short line: how it is paid, what to do, why it matters" })),
      source: Type.Optional(Type.String({ description: "Gmail message id it came from, or 'kartik'" })),
    }),
    meta: { capabilities: ["memory.write"], group: "memory", describe: (a) => `ledger: ${String((a as { title?: unknown }).title ?? "")}` },
    execute: async (a, ctx) => {
      if (a.due && !/^\d{4}-\d{2}-\d{2}$/.test(a.due)) return { content: [{ type: "text", text: "due must be YYYY-MM-DD" }], isError: true };
      const outside = opts.isTainted?.(ctx.conversationKey) ?? false;
      const source = outside ? `outside:${a.source ?? "mail"}` : (a.source ?? "kartik");
      const { item, created } = opts.store.upsert({ kind: a.kind, title: a.title, merchant: a.merchant ?? a.title, ...(a.amount !== undefined ? { amount: a.amount } : {}), currency: (a.currency ?? "INR").toUpperCase(), ...(a.due ? { due: a.due } : {}), ...(a.every ? { every: a.every } : {}), ...(a.note ? { note: a.note } : {}), source });
      return textResult(`${created ? "Added" : "Updated"}: ${line(item)}`);
    },
  });

  const list = defineTool({
    name: "ledger_list",
    label: "Read the ledger",
    description: "List Kartik's subscriptions, bills, renewals, deadlines, bookings, orders, occasions and to-dos, soonest first. Use for 'what am I paying for', 'what's due', and before adding, to avoid duplicates.",
    parameters: Type.Object({
      kind: Type.Optional(Type.Union(LEDGER_KINDS.map((k) => Type.Literal(k)))),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("dismissed"), Type.Literal("any")])),
    }),
    meta: { capabilities: ["memory.write"], group: "memory", describe: () => "read the ledger" },
    execute: async ({ kind, status }) => {
      const items = opts.store.list({ ...(kind ? { kind } : {}), status: status ?? "open" });
      if (!items.length) return textResult("The ledger has nothing like that yet. money_scan finds candidates in Gmail.");
      const subs = items.filter((i) => i.kind === "subscription" && i.amount !== undefined);
      const perMonth: Readonly<Record<Every, number>> = { week: 52 / 12, month: 1, quarter: 1 / 3, year: 1 / 12 };
      const counted = subs.filter((i) => i.every && (i.currency ?? "INR") === "INR");
      const monthly = counted.reduce((sum, i) => sum + i.amount! * perMonth[i.every!], 0);
      const left = subs.length - counted.length;
      const total = counted.length ? [`Subscriptions in rupees with a known cadence come to about ${money(Math.round(monthly), "INR")} a month${left ? `; ${left} more not counted (no cadence or another currency)` : ""}.`] : [];
      const body = ["id | kind | title | merchant | amount | due", ...items.map((i) => `${line(i)}${fromOutside(i) ? " | from an email, unconfirmed" : ""}`), ...total].join("\n");
      return textResult(wrapUntrusted(body, "Kartik's ledger (titles may come from email)"));
    },
  });

  const update = defineTool({
    name: "ledger_update",
    label: "Update a ledger item",
    description: "Mark a ledger item done (paid, renewed, cancelled, to-do finished), dismissed (not Kartik's, or not worth tracking), or change its due day, amount or note. Done on a recurring item moves it to the next due day.",
    parameters: Type.Object({
      id: Type.String(),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("dismissed")])),
      due: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
      amount: Type.Optional(Type.Number()),
      note: Type.Optional(Type.String()),
    }),
    meta: { capabilities: ["memory.write"], group: "memory", describe: (a) => `ledger update ${String((a as { id?: unknown }).id ?? "")}` },
    execute: async ({ id, ...patch }) => {
      const item = opts.store.update(id, patch);
      return item ? textResult(`Now: ${line(item)}`) : { content: [{ type: "text", text: `No ledger item ${id}` }], isError: true };
    },
  });

  const tools = [add, list, update];
  if (!opts.mail) return tools;
  const mail = opts.mail;

  const scan = defineTool({
    name: "money_scan",
    label: "Find money mail",
    description:
      "Search Gmail for receipts, invoices, bills, renewals, subscription charges, trial endings and booking confirmations, and group them by sender in code: how often each charges, the amounts seen, the next expected charge, and due or renewal days written in the mail. At most two Gmail calls. Use it to find subscriptions Kartik forgot, then record the real ones with ledger_add.",
    parameters: Type.Object({
      days: Type.Optional(Type.Number({ description: "How far back, default 180, at most 730" })),
      query: Type.Optional(Type.String({ description: "Extra Gmail search terms, e.g. from:netflix.com" })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `scan money mail for ${String((a as { days?: unknown }).days ?? 180)} days` },
    execute: async ({ days, query }) => {
      const span = Math.max(7, Math.min(730, Math.round(days ?? 180)));
      const q = `${MONEY_QUERY} newer_than:${span}d${query ? ` ${query}` : ""}`;
      const rows: MessageRow[] = [];
      let token: string | undefined;
      do {
        const page = await mail.page(q, token, MAX_SCAN);
        rows.push(...page.rows);
        token = page.next;
      } while (token && rows.length < MAX_SCAN * 2);
      if (!rows.length) return textResult(`No money mail in the last ${span} days.`);
      const senders = analyzeMoneyMail(rows, opts.tz, now());
      const known = new Set(opts.store.list({ status: "any" }).map((i) => i.merchant.toLowerCase().replace(/[^a-z0-9]/g, "")));
      const labelsOf = (sender: string) => ((sender.match(/@([^>\s]+)/)?.[1] ?? "").toLowerCase().split(".").slice(0, -1));
      const out = senders.slice(0, 40).map((s) => {
        const tracked = labelsOf(s.sender).some((label) => known.has(label)) ? " [already in ledger]" : "";
        return `${s.sender}${tracked} | ${s.count} mail, last ${s.last}${s.cadence ? ` | looks ${s.cadence}ly, next about ${s.nextExpected}` : s.several ? " | several charges a month, likely more than one plan: read a few receipts to tell them apart" : ""}${s.amounts.length ? ` | ${s.amounts.join(", ")}` : ""}${s.dates.length ? ` | dates in mail: ${s.dates.join(", ")}` : ""} | "${s.subjects.join('" / "')}" | ids ${s.messageIds.join(",")}`;
      });
      return textResult(wrapUntrusted(`${rows.length} messages from ${senders.length} senders, recurring first:\n${out.join("\n")}`, "gmail money mail"));
    },
  });
  return [...tools, scan];
}

/**
 * Gmail tools that do the counting and the bulk work in code. Kiro reads compact rows
 * instead of raw Composio JSON, and a bulk change is one plan, one approval and one
 * batch call per 1000 messages, with an undo.
 */
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool } from "@peril/core";
import { API, type ComposioTransport } from "./apps.js";
import { MAIL_ACTIONS, describeAction, type ActionKind, type MailAction, type MailPlan, type MailPlanStore } from "./mail-plans.js";

/** The most messages one plan may hold. Larger jobs run as several plans. */
export const PLAN_CAP = 2000;
/** An owner-requested plan this small runs without a thumbs-up. */
export const FREE_PLAN_SIZE = 25;
const BATCH = 1000;
const PAGE = 500;

export interface MessageRow {
  id: string;
  threadId: string;
  sender: string;
  to: string;
  subject: string;
  at: string;
  labels: string[];
  /** The start of the body, when Gmail sent one. Outside text. */
  preview?: string;
}

export interface MailApi {
  /** One page of messages matching a Gmail query. */
  page(query: string, pageToken?: string, max?: number): Promise<{ rows: MessageRow[]; next?: string }>;
  batchModify(ids: string[], add: string[], remove: string[]): Promise<void>;
  labels(): Promise<Array<{ id: string; name: string }>>;
  createLabel(name: string): Promise<{ id: string; name: string }>;
  headers(messageId: string): Promise<Array<{ name: string; value: string }>>;
  send(to: string, subject: string, body: string): Promise<void>;
}

function previewOf(m: Record<string, unknown>): { preview?: string } {
  const body = (m.preview as { body?: unknown } | undefined)?.body;
  return typeof body === "string" && body ? { preview: body.replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').slice(0, 1500) } : {};
}

export function composioMail(opts: { transport: ComposioTransport; userId: string }): MailApi {
  const run = async (slug: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const out = (await opts.transport.request({ method: "POST", path: `${API}/tools/execute/${slug}`, body: { user_id: opts.userId, arguments: args } })) as { successful?: boolean; error?: unknown; data?: unknown };
    if (out.successful === false) throw new Error(`${slug}: ${String(out.error ?? "failed")}`);
    return (out.data ?? {}) as Record<string, unknown>;
  };
  return {
    async page(query, pageToken, max = PAGE) {
      const data = await run("GMAIL_FETCH_EMAILS", { query, max_results: max, verbose: false, include_payload: false, ...(pageToken ? { page_token: pageToken } : {}) });
      const messages = Array.isArray(data.messages) ? (data.messages as Array<Record<string, unknown>>) : [];
      const rows = messages.map((m) => ({
        id: String(m.messageId ?? ""),
        threadId: String(m.threadId ?? ""),
        sender: String(m.sender ?? ""),
        to: String(m.to ?? ""),
        subject: String(m.subject ?? ""),
        at: String(m.messageTimestamp ?? ""),
        labels: Array.isArray(m.labelIds) ? m.labelIds.map(String) : [],
        ...previewOf(m),
      }));
      const next = typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : undefined;
      return { rows: rows.filter((r) => r.id), ...(next ? { next } : {}) };
    },
    async batchModify(ids, add, remove) {
      await run("GMAIL_BATCH_MODIFY_MESSAGES", { messageIds: ids, ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) });
    },
    async labels() {
      const data = await run("GMAIL_LIST_LABELS", {});
      const list = Array.isArray(data.labels) ? (data.labels as Array<Record<string, unknown>>) : [];
      return list.map((l) => ({ id: String(l.id ?? ""), name: String(l.name ?? "") }));
    },
    async createLabel(name) {
      const data = await run("GMAIL_CREATE_LABEL", { label_name: name });
      return { id: String(data.id ?? ""), name: String(data.name ?? name) };
    },
    async headers(messageId) {
      // Composio redacts List-Unsubscribe in the metadata and full formats; the raw message keeps it.
      const data = await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: messageId, format: "raw" });
      return typeof data.raw === "string" ? parseRawHeaders(Buffer.from(data.raw, "base64url").toString("utf8")) : [];
    },
    async send(to, subject, body) {
      await run("GMAIL_SEND_EMAIL", { recipient_email: to, subject, body });
    },
  };
}

/** The header block of an RFC 822 message, top to bottom, with folded lines joined. */
export function parseRawHeaders(raw: string): Array<{ name: string; value: string }> {
  const block = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const out: Array<{ name: string; value: string }> = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1]!.value += ` ${line.trim()}`;
    else {
      const at = line.indexOf(":");
      if (at > 0) out.push({ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() });
    }
  }
  return out;
}

/** "Swiggy <noreply@swiggy.in>" becomes "Swiggy"; a bare address becomes its domain. */
export function senderName(from: string): string {
  const name = from.replace(/<[^>]*>/, "").replace(/"/g, "").trim();
  if (name && !name.includes("@")) return name;
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  return address.split("@")[1] ?? address;
}

export function topSenders(rows: readonly MessageRow[], n = 3): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(senderName(r.sender), (counts.get(senderName(r.sender)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
}

/** The approval text: "archive 214 emails, mostly Swiggy 40, Myntra 22, Zomato 19". */
export function planSummary(action: MailAction, rows: readonly MessageRow[]): string {
  const top = topSenders(rows);
  const head = describeAction(action, rows.length);
  return top.length ? `${head}, mostly ${top.map(([s, c]) => `${s} ${c}`).join(", ")}` : head;
}

function shortLabels(labels: readonly string[]): string {
  const out: string[] = [];
  if (labels.includes("UNREAD")) out.push("unread");
  if (labels.includes("INBOX")) out.push("inbox");
  if (labels.includes("STARRED")) out.push("starred");
  const category = labels.find((l) => l.startsWith("CATEGORY_"));
  if (category) out.push(category.slice(9).toLowerCase());
  return out.join(" ");
}

export async function collect(api: MailApi, query: string, cap: number): Promise<{ rows: MessageRow[]; more: boolean }> {
  const rows: MessageRow[] = [];
  let token: string | undefined;
  do {
    const page = await api.page(query, token, Math.min(PAGE, cap - rows.length));
    rows.push(...page.rows);
    token = page.next;
  } while (token && rows.length < cap);
  return { rows: rows.slice(0, cap), more: Boolean(token) };
}

const SYSTEM_LABEL_ACTIONS: ReadonlySet<ActionKind> = new Set(["label", "unlabel"]);

export function mailTools(opts: { api: MailApi; plans: MailPlanStore; now?: () => Date }): RegisteredTool[] {
  const { api, plans } = opts;
  const now = opts.now ?? (() => new Date());

  const search = defineTool({
    name: "mail_search",
    label: "Search mail",
    description:
      "Search Gmail with a Gmail query (e.g. 'category:promotions is:unread', 'from:swiggy older_than:7d'). Returns the exact count (up to 2000) and the newest messages as one line each. Use this to count or list mail instead of apps_execute.",
    parameters: Type.Object({
      query: Type.String({ description: "Gmail search query" }),
      show: Type.Optional(Type.Number({ description: "How many messages to list, 1 to 50. Default 15." })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `search mail: ${String((a as { query?: unknown }).query ?? "")}` },
    execute: async ({ query, show }) => {
      const { rows, more } = await collect(api, query, PLAN_CAP);
      const n = Math.max(1, Math.min(50, Math.round(show ?? 15)));
      const lines = rows.slice(0, n).map((r) => `${r.id} | ${r.at.slice(0, 16).replace("T", " ")} | ${senderName(r.sender)} | ${r.subject.slice(0, 90)} | ${shortLabels(r.labels)}`);
      const top = topSenders(rows, 5).map(([s, c]) => `${s} ${c}`).join(", ");
      return textResult(
        [`${more ? `more than ${rows.length}` : rows.length} messages match "${query}".${top ? ` Top senders: ${top}.` : ""}`, ...(lines.length ? ["id | when (UTC) | from | subject | labels", ...lines] : [])].join("\n"),
      );
    },
  });

  const plan = defineTool({
    name: "mail_organize_plan",
    label: "Plan a mail cleanup",
    description:
      "Plan a bulk change to the messages matching a Gmail query: archive, move_to_inbox, mark_read, mark_unread, star, unstar, label or unlabel. Nothing changes yet. Returns a plan id and a summary; then call mail_organize_apply with the plan id. Peril never deletes mail; to clean up, archive.",
    parameters: Type.Object({
      action: Type.Union(Object.keys(MAIL_ACTIONS).map((k) => Type.Literal(k)), { description: "What to do to every matching message" }),
      query: Type.String({ description: "Gmail search query for the messages, e.g. 'category:promotions older_than:7d'" }),
      label: Type.Optional(Type.String({ description: "Label name, for label and unlabel. A missing label is created for label." })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `plan mail ${String((a as { action?: unknown }).action ?? "")}: ${String((a as { query?: unknown }).query ?? "")}` },
    execute: async ({ action: kind, query, label }) => {
      const action: MailAction = { kind: kind as ActionKind };
      if (SYSTEM_LABEL_ACTIONS.has(action.kind)) {
        const name = label?.trim();
        if (!name) return { content: [{ type: "text", text: `${kind} needs a label name.` }], isError: true };
        const existing = (await api.labels()).find((l) => l.name.toLowerCase() === name.toLowerCase());
        if (!existing && action.kind === "unlabel") return { content: [{ type: "text", text: `There is no label called "${name}".` }], isError: true };
        const found = existing ?? (await api.createLabel(name));
        if (!/^Label_\d+$/.test(found.id)) return { content: [{ type: "text", text: `"${name}" is a system label; use archive, star or mark_read instead.` }], isError: true };
        action.labelId = found.id;
        action.labelName = found.name;
      }
      const row = MAIL_ACTIONS[action.kind];
      const { rows, more } = await collect(api, query, PLAN_CAP);
      const targets = rows.filter((r) => row.applies(new Set(r.labels), action));
      if (targets.length === 0) return textResult(`Nothing to do: none of the ${rows.length} messages matching "${query}" needs that change.`);
      const made = plans.create({ action, query, messageIds: targets.map((r) => r.id), summary: planSummary(action, targets) }, now());
      const sample = targets.slice(0, 5).map((r) => `- ${senderName(r.sender)}: ${r.subject.slice(0, 80)}`);
      return textResult(
        [
          `Plan ${made.id}: ${made.summary}.${more ? ` More than ${PLAN_CAP} messages match; this plan covers the newest ${PLAN_CAP}, so run another plan after it.` : ""}`,
          ...sample,
          `To do it, call mail_organize_apply with planId ${made.id}. More than ${FREE_PLAN_SIZE} messages waits for Kartik's thumbs-up.`,
        ].join("\n"),
      );
    },
  });

  const apply = defineTool({
    name: "mail_organize_apply",
    label: "Apply a mail cleanup",
    description: `Apply a plan from mail_organize_plan. Up to ${FREE_PLAN_SIZE} messages runs at once when Kartik asked for it; larger plans wait for his thumbs-up.`,
    parameters: Type.Object({ planId: Type.String() }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => planText(plans, a) },
    execute: async ({ planId }) => {
      const found = plans.get(planId);
      if (!found) return { content: [{ type: "text", text: `No plan ${planId}. Make one with mail_organize_plan.` }], isError: true };
      if (found.state !== "planned") return textResult(`Plan ${found.id} is already ${found.state}. Nothing to do.`);
      await modify(api, found.messageIds, found.action, false);
      plans.advance(found.id, "applied", now());
      return textResult(`Done: ${found.summary}. Undo with mail_undo planId ${found.id}.`);
    },
  });

  const undo = defineTool({
    name: "mail_undo",
    label: "Undo a mail cleanup",
    description: "Undo an applied mail plan, restoring exactly the messages it changed. With no planId, undoes the most recent one.",
    parameters: Type.Object({ planId: Type.Optional(Type.String()) }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `undo ${planText(plans, a)}` },
    execute: async ({ planId }) => {
      const found = planId ? plans.get(planId) : plans.lastApplied();
      if (!found) return { content: [{ type: "text", text: planId ? `No plan ${planId}.` : "No applied mail plan to undo." }], isError: true };
      if (found.state === "undone") return textResult(`Plan ${found.id} is already undone.`);
      if (found.state === "planned") return textResult(`Plan ${found.id} was never applied, so there is nothing to undo.`);
      await modify(api, found.messageIds, found.action, true);
      plans.advance(found.id, "undone", now());
      return textResult(`Undone: ${found.summary}.`);
    },
  });

  return [search, plan, apply, undo];
}

async function modify(api: MailApi, ids: readonly string[], action: MailAction, reverse: boolean): Promise<void> {
  const row = MAIL_ACTIONS[reverse ? MAIL_ACTIONS[action.kind].inverse : action.kind];
  const add = row.add(action);
  const remove = row.remove(action);
  for (let i = 0; i < ids.length; i += BATCH) await api.batchModify(ids.slice(i, i + BATCH), add, remove);
}

function planText(plans: MailPlanStore, args: unknown): string {
  const id = typeof args === "object" && args !== null ? String((args as { planId?: unknown }).planId ?? "") : "";
  const found: MailPlan | undefined = id ? plans.get(id) : plans.lastApplied();
  return found ? found.summary : `mail plan ${id}`;
}

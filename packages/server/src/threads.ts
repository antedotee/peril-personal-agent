/**
 * Threads Peril is waiting on. A watch is opened when Peril sends an email for Kartik, or
 * when he asks Peril to follow something up. Its state is read from the thread itself: a
 * message from someone other than Kartik after the watch began is a reply, wherever an
 * earlier check stopped. Plain code checks; Kiro runs only when a reply lands.
 */
import { Database } from "bun:sqlite";
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool } from "@peril/core";
import { API, type ComposioTransport } from "@peril/tools-mcp";

export type WatchState = "watching" | "due" | "replied" | "closed";
export type WatchPurpose = "reply" | "scheduling" | "owner_asked";

export interface ThreadWatch {
  threadId: string;
  subject: string;
  counterparts: string[];
  purpose: WatchPurpose;
  note: string;
  since: string;
  dueAt: string;
  state: WatchState;
  nudges: number;
  checkedAt: string;
}

const NEXT: Readonly<Record<WatchState, readonly WatchState[]>> = {
  watching: ["replied", "due", "closed"],
  due: ["watching", "replied", "closed"],
  replied: ["closed"],
  closed: [],
};

export const MAX_NUDGES = 2;
/** How often a watch is checked by polling when no webhook has told Peril about it. */
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface ThreadMessage {
  id: string;
  sender: string;
  at: string;
  labels: string[];
  subject: string;
  preview: string;
  to: string;
}

function address(from: string): string {
  return (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
}

/** The first message after the watch began that someone other than Kartik sent. */
export function replyIn(watch: ThreadWatch, messages: readonly ThreadMessage[], owner: string): ThreadMessage | undefined {
  const me = owner.toLowerCase();
  return messages.find((m) => m.at > watch.since && !m.labels.includes("SENT") && address(m.sender) !== me);
}

export class WatchStore {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS thread_watches (thread_id TEXT PRIMARY KEY, watch TEXT NOT NULL)");
  }

  get(threadId: string): ThreadWatch | undefined {
    const row = this.db.query<{ watch: string }, [string]>("SELECT watch FROM thread_watches WHERE thread_id = ?").get(threadId);
    return row ? (JSON.parse(row.watch) as ThreadWatch) : undefined;
  }

  open(): ThreadWatch[] {
    return this.db
      .query<{ watch: string }, []>("SELECT watch FROM thread_watches")
      .all()
      .map((r) => JSON.parse(r.watch) as ThreadWatch)
      .filter((w) => w.state === "watching" || w.state === "due");
  }

  private save(w: ThreadWatch): ThreadWatch {
    this.db.query("INSERT OR REPLACE INTO thread_watches (thread_id, watch) VALUES (?, ?)").run(w.threadId, JSON.stringify(w));
    return w;
  }

  /** Start watching, or restart a closed or replied watch on the same thread. */
  watch(w: Omit<ThreadWatch, "state" | "nudges" | "checkedAt">): ThreadWatch {
    const existing = this.get(w.threadId);
    if (existing && (existing.state === "watching" || existing.state === "due")) return this.save({ ...existing, dueAt: w.dueAt, purpose: w.purpose, note: w.note || existing.note });
    return this.save({ ...w, state: "watching", nudges: 0, checkedAt: w.since });
  }

  /** Move a watch along the table. A move to the state it is in is a no-op; a move the table forbids throws. */
  move(threadId: string, to: WatchState, patch: Partial<ThreadWatch> = {}): ThreadWatch {
    const w = this.get(threadId);
    if (!w) throw new Error(`no watch on ${threadId}`);
    if (w.state === to) return this.save({ ...w, ...patch });
    if (!NEXT[w.state].includes(to)) throw new Error(`watch ${threadId} is ${w.state} and cannot become ${to}`);
    return this.save({ ...w, ...patch, state: to });
  }

  checked(threadId: string, at: Date): void {
    const w = this.get(threadId);
    if (w) this.save({ ...w, checkedAt: at.toISOString() });
  }

  /** The next moment a watch needs code: a due time, or the next poll. */
  nextDue(): Date | undefined {
    const times = this.open().flatMap((w) => (w.state === "watching" ? [Date.parse(w.dueAt), Date.parse(w.checkedAt) + CHECK_EVERY_MS] : [Date.parse(w.checkedAt) + CHECK_EVERY_MS]));
    return times.length ? new Date(Math.min(...times)) : undefined;
  }
}

export interface ThreadApi {
  messages(threadId: string): Promise<ThreadMessage[]>;
}

export function composioThreads(opts: { transport: ComposioTransport; userId: string }): ThreadApi {
  return {
    async messages(threadId) {
      const out = (await opts.transport.request({ method: "POST", path: `${API}/tools/execute/GMAIL_FETCH_MESSAGE_BY_THREAD_ID`, body: { user_id: opts.userId, arguments: { thread_id: threadId } } })) as { successful?: boolean; error?: unknown; data?: { messages?: unknown } };
      if (out.successful === false) throw new Error(String(out.error ?? "thread fetch failed"));
      const list = Array.isArray(out.data?.messages) ? (out.data!.messages as Array<Record<string, unknown>>) : [];
      return list.map((m) => ({
        id: String(m.messageId ?? ""),
        sender: String(m.sender ?? ""),
        at: String(m.messageTimestamp ?? ""),
        labels: Array.isArray(m.labelIds) ? m.labelIds.map(String) : [],
        subject: String(m.subject ?? ""),
        preview: String((m.preview as { body?: unknown } | undefined)?.body ?? m.messageText ?? "").slice(0, 1200),
        to: String(m.to ?? ""),
      }));
    },
  };
}

export type WatchOutcome = { kind: "replied"; watch: ThreadWatch; message: ThreadMessage } | { kind: "due"; watch: ThreadWatch } | { kind: "gave_up"; watch: ThreadWatch };

/** Check every open watch that is due or has not been checked for a while. */
export async function checkWatches(opts: { store: WatchStore; api: ThreadApi; owner: string; now: Date }): Promise<WatchOutcome[]> {
  const { store, api, owner, now } = opts;
  const out: WatchOutcome[] = [];
  for (const w of store.open()) {
    const isDue = w.state === "watching" && Date.parse(w.dueAt) <= now.getTime();
    const stale = Date.parse(w.checkedAt) + CHECK_EVERY_MS <= now.getTime();
    if (!isDue && !stale) continue;
    const reply = replyIn(w, await api.messages(w.threadId), owner);
    store.checked(w.threadId, now);
    if (reply) {
      out.push({ kind: "replied", watch: store.move(w.threadId, "replied"), message: reply });
    } else if (isDue && w.nudges >= MAX_NUDGES) {
      out.push({ kind: "gave_up", watch: store.move(w.threadId, "closed") });
    } else if (isDue) {
      out.push({ kind: "due", watch: store.move(w.threadId, "due") });
    }
  }
  return out;
}

/** After Peril sends in a thread: open a watch, or count a nudge on one that was due. */
export function afterSend(store: WatchStore, opts: { threadId: string; subject: string; to: string[]; now: Date; days?: number }): ThreadWatch {
  const dueAt = new Date(opts.now.getTime() + (opts.days ?? 3) * 86_400_000).toISOString();
  const existing = store.get(opts.threadId);
  if (existing?.state === "due") return store.move(opts.threadId, "watching", { nudges: existing.nudges + 1, dueAt, since: opts.now.toISOString() });
  return store.watch({ threadId: opts.threadId, subject: opts.subject, counterparts: opts.to, purpose: existing?.purpose ?? "reply", note: existing?.note ?? "", since: opts.now.toISOString(), dueAt });
}

export function followUpTools(opts: { store: WatchStore; api: ThreadApi; owner: string; now?: () => Date }): RegisteredTool[] {
  const { store, api } = opts;
  const now = opts.now ?? (() => new Date());

  const follow = defineTool({
    name: "mail_follow_up",
    label: "Follow up on a thread",
    description:
      "Watch an email thread for a reply. Peril tells Kartik when someone replies, and offers a nudge if nobody has by the due day. purpose: reply (waiting on an answer), scheduling (a meeting time is being agreed), owner_asked (Kartik asked to be reminded). Emails Peril sends are watched for 3 days on their own.",
    parameters: Type.Object({
      threadId: Type.String(),
      days: Type.Optional(Type.Number({ description: "Days until a nudge is offered, 1 to 30. Default 3." })),
      purpose: Type.Optional(Type.Union([Type.Literal("reply"), Type.Literal("scheduling"), Type.Literal("owner_asked")])),
      note: Type.Optional(Type.String({ description: "What Peril is waiting for, in a few words" })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `follow up on thread ${String((a as { threadId?: unknown }).threadId ?? "")}` },
    execute: async ({ threadId, days, purpose, note }) => {
      const messages = await api.messages(threadId);
      if (messages.length === 0) return { content: [{ type: "text", text: `No thread ${threadId}.` }], isError: true };
      const me = opts.owner.toLowerCase();
      const others = [...new Set(messages.flatMap((m) => [address(m.sender), ...m.to.split(",").map(address)]).filter((a) => a && a !== me))];
      const span = Math.max(1, Math.min(30, Math.round(days ?? 3)));
      const w = store.watch({
        threadId,
        subject: messages[0]!.subject,
        counterparts: others,
        purpose: purpose ?? "owner_asked",
        note: note ?? "",
        since: now().toISOString(),
        dueAt: new Date(now().getTime() + span * 86_400_000).toISOString(),
      });
      return textResult(`Watching "${w.subject}" with ${w.counterparts.join(", ") || "nobody else yet"}. A nudge is offered on ${w.dueAt.slice(0, 10)} if nobody replies.`);
    },
  });

  const list = defineTool({
    name: "mail_follow_up_list",
    label: "Threads Peril is watching",
    description: "List the email threads Peril is waiting on, with who and when a nudge is due.",
    parameters: Type.Object({}),
    meta: { capabilities: ["email.read"], group: "apps", describe: () => "list follow-ups" },
    execute: async () => {
      const open = store.open();
      return textResult(open.length ? open.map((w) => `${w.threadId} | "${w.subject}" | ${w.counterparts.join(", ")} | ${w.state} | nudge ${w.dueAt.slice(0, 10)} | ${w.nudges} nudges sent${w.note ? ` | ${w.note}` : ""}`).join("\n") : "No threads are being watched.");
    },
  });

  const stop = defineTool({
    name: "mail_follow_up_stop",
    label: "Stop following up",
    description: "Stop watching a thread, by thread id.",
    parameters: Type.Object({ threadId: Type.String() }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `stop following thread ${String((a as { threadId?: unknown }).threadId ?? "")}` },
    execute: async ({ threadId }) => {
      const w = store.get(threadId);
      if (!w) return { content: [{ type: "text", text: `Not watching ${threadId}.` }], isError: true };
      store.move(threadId, "closed");
      return textResult(`Stopped watching "${w.subject}".`);
    },
  });

  return [follow, list, stop];
}

/** Thread id, subject and recipients of a successful send, read from the apps_execute call and its result. */
export function sendOf(name: string, args: unknown, resultText: string): { threadId: string; subject: string; to: string[] } | undefined {
  if (name !== "apps_execute") return undefined;
  const a = (args ?? {}) as { slug?: unknown; arguments?: Record<string, unknown> };
  const slug = String(a.slug ?? "").toUpperCase();
  if (slug !== "GMAIL_SEND_EMAIL" && slug !== "GMAIL_REPLY_TO_THREAD") return undefined;
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(resultText) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const threadId = String(data.threadId ?? data.thread_id ?? (a.arguments?.thread_id as string | undefined) ?? "");
  if (!threadId) return undefined;
  const args_ = a.arguments ?? {};
  const to = [args_.recipient_email, ...(Array.isArray(args_.extra_recipients) ? args_.extra_recipients : [])].filter((x): x is string => typeof x === "string" && x.includes("@")).map((x) => x.toLowerCase());
  return { threadId, subject: String(args_.subject ?? ""), to };
}

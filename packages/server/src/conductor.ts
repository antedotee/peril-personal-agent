/**
 * The conductor decides whether Kiro runs at all. Plain code handles everything it can:
 * duplicates, strangers, read receipts, tapback approvals, plain yes/no answers, verbatim
 * reminders and quiet hours. Kiro runs only when a message needs judgment.
 */
import type { Approval, ApprovalStore, AuditLog, MemoryStore, OwnerNotifier, ScheduleEntry, Scheduler } from "@peril/core";
import { normalizeEmail, normalizePhone } from "@peril/core";
import type { TurnResult } from "@peril/brain";
import { TAPBACK, isApprove, isDeny, type InboundEvent, type OwnerLine, type ReplyLine } from "@peril/channel";
import type { McpCallResult, SessionKind } from "@peril/tools-mcp";
import { HUMAN_LINGER, during, type Holds } from "./holds.js";
import { isQuiet, nextAwake, type QuietHours } from "./clock.js";
import type { PerilStore } from "./store.js";
import { cleanReply, localTime } from "./text.js";
import type { WatcherStore } from "./watchers.js";
import type { CodeBox } from "./codebox.js";
import type { WatchOutcome } from "./threads.js";
import { wrapExternal } from "@peril/tools-mcp";

export interface BrainLike {
  run(opts: { key: string; kind: SessionKind; text: string }): Promise<TurnResult>;
  forget(key: string): void;
  cancel(key: string): void;
}

export interface ConductorDeps {
  owner: { name: string; phone: string; email?: string | undefined; timezone: string };
  agentName: string;
  quietHours: QuietHours;
  line: OwnerLine & ReplyLine & { adoptOwnerSpace?: (spaceId: string) => void };
  brain: BrainLike;
  store: PerilStore;
  approvals: ApprovalStore;
  audit: AuditLog;
  memory: MemoryStore;
  scheduler: Scheduler;
  notifier: OwnerNotifier;
  holds: Holds;
  /** Recompute and set the next cron-job.org wake. */
  replan: () => Promise<void>;
  /** Run an approved tool call through the guard. */
  runApproved?: (call: { name: string; args: unknown; scope: string }) => Promise<McpCallResult>;
  /** Files the owner sends land here. */
  inboxDir: string;
  saveFile?: (path: string, data: Buffer) => Promise<void>;
  watchers?: WatcherStore;
  codes?: CodeBox;
  /** Email threads Peril is waiting on: checked on each tick, in code. */
  followUps?: { check: (now: Date) => Promise<WatchOutcome[]>; nextDue: () => Date | undefined };
  /** Meeting heads-ups, planned and sent in code. */
  headsUps?: { sync: (now: Date) => Promise<void>; due: (now: Date) => string[]; nextDue: (now: Date) => Date | undefined };
  /** Counts of email that arrived without waking Kiro since the last brief, by Gmail tab. Reading them starts a new count. */
  takeSkippedMail?: () => string;
  /** Lines worked out in code for the morning brief: what is due, who is waiting, what is pending. */
  briefingNotes?: (now: Date) => Promise<{ text: string; delivered: () => void }>;
  /** Facts worked out in code for the weekly life-admin review: the ledger, open threads, check-in rate. */
  reviewNotes?: (now: Date) => Promise<string>;
  /** Lines for the nightly memory review: how check-ins and approvals went. */
  nightlyNotes?: (now: Date) => string;
  /** Counts Peril's own texts and whether Kartik answers them. */
  checkins?: { sent: (now: Date) => void; replied: (now: Date) => void };
  /** Turns a voice memo into text, when whisper is installed. */
  transcribe?: (path: string) => Promise<string | undefined>;
  now?: () => Date;
  replyBudgetMs?: number;
  /** How often the typing bubble is sent again while Kiro works. */
  typingRefreshMs?: number;
  debounceMs?: number;
}

export const OWNER_KEY = "owner";
export const FOLLOW_UP_AFTER_MS = 20 * 60 * 60 * 1000;
/** An urgent text with no answer from Kartik is sent once more after this long. */
export const URGENT_RETRY_MS = 30 * 60 * 1000;
const URGENT_KEY = "urgent:pending";
type UrgentPending = { text: string; at: string };
/** Every urgent text still waiting for Kartik, each chased once on its own clock. */
type UrgentQueue = UrgentPending[];
/** A scheduled prompt that starts with this is texted as is, with no model call. */
export const SAY_PREFIX = "say:";

/** The confirmation after a 👍: the action without the body the owner just read, cut at a word if still long. */
export function doneText(summary: string): string {
  const head = summary.split(' saying: "')[0]!.trim();
  if (head.length <= 300) return head;
  const cut = head.slice(0, 300);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 200))}…`;
}
const AUTH_NOTICE_KEY = "auth-notice-at";
const AUTH_NOTICE_EVERY_MS = 60 * 60 * 1000;

export type Proactive = "requested" | "initiative";

/** A background job handed to a deep session. Kept in peril.db so a restart can tell what it lost. */
export interface TaskRecord {
  key: string;
  brief: string;
  state: "running" | "done" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  /** What the task texted Kartik, or why it stopped. */
  result?: string;
}

const TASKS_KEY = "deep-tasks";
const MAX_TASKS = 20;

/** Peril's own tools whose first result line is written for Kartik, so it is texted after his thumbs-up. */
const OWN_REPORT_TOOLS: ReadonlySet<string> = new Set(["mail_unsubscribe_apply"]);

const POINTS_AT_APPROVAL = /👍|thumbs.?up|approv|waiting (for|on) (you|your)/i;

export class Conductor {
  private readonly now: () => Date;
  private buffer: string[] = [];
  private bufferTimer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private deepCounter = 0;
  private turnCounter = 0;
  private ticking: Promise<{ fired: string[] }> | undefined;
  private readonly background = new Set<Promise<unknown>>();
  /** The approval a turn raised, by conversation key. Kiro's own words in that turn explain it, so they keep a bare yes or no bound to it. */
  private readonly raisedInTurn = new Map<string, string>();

  constructor(private readonly deps: ConductorDeps) {
    this.now = deps.now ?? (() => new Date());
    // A task still marked running belongs to a process that is gone.
    const stale = this.tasks().filter((t) => t.state === "running");
    for (const t of stale) this.saveTask({ ...t, state: "interrupted", finishedAt: this.now().toISOString(), result: "Peril restarted before it finished" });
  }

  /** Background tasks, newest first. */
  tasks(): TaskRecord[] {
    return JSON.parse(this.deps.store.getValue(TASKS_KEY) ?? "[]") as TaskRecord[];
  }

  private saveTask(task: TaskRecord): void {
    const rest = this.tasks().filter((t) => t.key !== task.key);
    this.deps.store.setValue(TASKS_KEY, JSON.stringify([task, ...rest].slice(0, MAX_TASKS)));
  }

  isOwner(from: string): boolean {
    const phone = normalizePhone(from);
    if (phone && phone === normalizePhone(this.deps.owner.phone)) return true;
    const email = normalizeEmail(from);
    return Boolean(email && this.deps.owner.email && email === normalizeEmail(this.deps.owner.email));
  }

  /** Wait for debounced and background work. Tests and graceful shutdown use it. */
  async settle(): Promise<void> {
    if (this.bufferTimer) {
      clearTimeout(this.bufferTimer);
      this.bufferTimer = undefined;
      this.flushing = this.flushing.then(() => this.flush()).catch((e: unknown) => this.logError("flush", e));
    }
    await this.flushing;
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** Text the owner. Anything but an approval text means a bare "yes" no longer refers to that approval. */
  private async text(body: string): Promise<string | undefined> {
    const id = await this.deps.line.text(body);
    this.deps.approvals.clearPrompted();
    return id;
  }

  private logError(where: string, error: unknown): void {
    this.deps.audit.append({ kind: "error", conversationKey: OWNER_KEY, detail: { where, message: error instanceof Error ? error.message : String(error) } });
  }

  // Inbound ------------------------------------------------------------------

  async onInbound(event: InboundEvent): Promise<void> {
    const { store, line, audit } = this.deps;
    if (!store.firstSight(`imessage:${event.id}`, this.now())) return;
    if (!this.isOwner(event.from)) return this.onStranger(event);
    // iMessage chat ids carry ";-;" for a one-to-one chat and ";+;" for a group.
    if (!event.spaceId.includes(";+;")) {
      line.adoptOwnerSpace?.(event.spaceId);
      store.setValue("owner-space", event.spaceId);
    }
    await this.deps.holds.hold("human", HUMAN_LINGER);
    audit.append({ kind: "inbound", conversationKey: OWNER_KEY, principal: "owner", detail: { kind: event.kind } });
    store.clearOpenLoops();
    this.deps.checkins?.replied(this.now());
    store.setValue(URGENT_KEY, undefined);
    switch (event.kind) {
      case "tapback":
        return this.onTapback(event.emoji, event.targetId);
      case "text": {
        await line.markRead(event.id);
        if (this.deps.codes?.offer(event.text)) {
          await line.react(event.id, TAPBACK.done);
          return this.enqueue(`(${this.deps.owner.name} sent the ${this.deps.codes.waitingFor} code. Call fill_code with the input's ref.)`);
        }
        const answered = this.deps.approvals.matchReply(event.text);
        if (answered && answered.approval.status !== "pending") return this.afterVerdict(answered.approval, answered.approved);
        if (/^\s*\/fresh\s*$/i.test(event.text)) return this.freshStart(event.id);
        await line.react(event.id, TAPBACK.seen);
        return this.enqueue(event.text);
      }
      case "file":
        await line.markRead(event.id);
        return this.onFile(event);
      case "other":
        await line.markRead(event.id);
        return;
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  }

  private async onStranger(event: InboundEvent): Promise<void> {
    const { line, notifier } = this.deps;
    if (event.kind === "text" || event.kind === "file") {
      await line.replyTo(event, `Hi, this is ${this.deps.agentName}, ${this.deps.owner.name}'s assistant. I only take requests from ${this.deps.owner.name}, so I can't help here.`);
    }
    await notifier.notify({ conversationKey: `imessage:${event.from}`, principal: `stranger:${event.from}`, action: "talk to you through me", outcome: "declined" }, event.from || "Someone");
  }

  private async onTapback(emoji: string, targetId: string): Promise<void> {
    const token = this.deps.store.approvalFor(targetId);
    if (!token) return;
    const approved = isApprove(emoji) ? true : isDeny(emoji) ? false : undefined;
    if (approved === undefined || this.deps.approvals.get(token)?.status !== "pending") return;
    const resolved = this.deps.approvals.resolve(token, approved);
    if (resolved) await this.afterVerdict(resolved, approved);
  }

  private async afterVerdict(approval: Approval, approved: boolean): Promise<void> {
    this.deps.audit.append({ kind: "approval", conversationKey: approval.conversationKey, principal: "owner", detail: { token: approval.token, status: approval.status, summary: approval.summary } });
    // Feedback is memory: the nightly review reads what Kartik approved and turned down.
    this.deps.memory.appendJournal(`${approved ? "Kartik approved" : "Kartik turned down"}: ${approval.summary}`, this.now());
    if (!approved) {
      this.note(approval.conversationKey, `Owner declined: ${approval.summary}. Do not do it.`);
      return;
    }
    const call = this.deps.store.callFor(approval.token);
    if (call && this.deps.runApproved) {
      const result = await during(this.deps.holds, `approved-${approval.token}`, () => this.deps.runApproved!(call));
      const detail = result.content.map((c) => (c.type === "text" ? c.text : "")).join(" ").slice(0, 300);
      this.note(call.scope, `Owner approved and Peril ran: ${approval.summary}. Result: ${detail}`);
      const firstLine = detail.split("\n")[0] ?? "";
      const done = OWN_REPORT_TOOLS.has(call.name) && firstLine ? firstLine : doneText(approval.summary);
      await this.text(result.isError ? `couldn't do it: ${detail.slice(0, 160)}` : `done ✅ ${done}`);
      return;
    }
    const key = approval.conversationKey;
    await this.turn({
      key,
      kind: kindFor(key),
      text: `Owner approved: ${approval.summary}. Do it now with exactly the same arguments, then confirm to the owner in one short line.`,
      ownerTurn: true,
      proactive: "requested",
    });
  }

  private async onFile(event: Extract<InboundEvent, { kind: "file" }>): Promise<void> {
    const { saveFile, transcribe, inboxDir } = this.deps;
    const safe = event.name.replace(/[^\w.-]/g, "_").slice(0, 80) || "file";
    const path = `${inboxDir}/${Date.now()}-${safe}`;
    const data = await event.read();
    await (saveFile ?? ((p, d) => Bun.write(p, d).then(() => undefined)))(path, data);
    if (event.voice && transcribe) {
      const text = await transcribe(path);
      if (text) return this.enqueue(`(voice memo) ${text}`);
    }
    return this.enqueue(`(${this.deps.owner.name} sent a file: ${path}, ${event.mimeType})`);
  }

  /** "/fresh" drops the chat session and its taint. Memory carries over. */
  private freshStart(messageId: string): Promise<void> {
    this.deps.brain.forget(OWNER_KEY);
    this.deps.store.clearTaint(OWNER_KEY);
    return this.deps.line.react(messageId, TAPBACK.done);
  }

  /** A runtime note for the chat session, such as Kartik handing the screen back. It runs a turn like his own message. */
  noteForChat(text: string): void {
    this.enqueue(text);
  }
  private enqueue(text: string): void {
    this.buffer.push(text);
    if (this.bufferTimer) clearTimeout(this.bufferTimer);
    this.bufferTimer = setTimeout(() => {
      this.bufferTimer = undefined;
      this.flushing = this.flushing.then(() => this.flush()).catch((e: unknown) => this.logError("flush", e));
    }, this.deps.debounceMs ?? 2000);
  }

  private async flush(): Promise<void> {
    const texts = this.buffer;
    this.buffer = [];
    if (texts.length === 0) return;
    const text = texts.length === 1 ? texts[0]! : texts.map((t, i) => `(${i + 1}) ${t}`).join("\n");
    await this.turn({ key: OWNER_KEY, kind: "chat", text, ownerTurn: true, proactive: "requested", ack: true });
  }

  // Turns --------------------------------------------------------------------

  private pendingNotes(key: string): string[] {
    const raw = this.deps.store.getValue(`notes:${key}`);
    this.deps.store.setValue(`notes:${key}`, undefined);
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  private note(key: string, text: string): void {
    const raw = this.deps.store.getValue(`notes:${key}`);
    const list = raw ? (JSON.parse(raw) as string[]) : [];
    list.push(text);
    this.deps.store.setValue(`notes:${key}`, JSON.stringify(list.slice(-10)));
  }

  /** The context Peril adds in front of a prompt: time, new notes, and memory when it changed. */
  private header(key: string): string {
    const { memory, store, owner, approvals } = this.deps;
    const now = this.now();
    const lines = [`[now: ${localTime(now, owner.timezone)} (${owner.timezone})]`];
    const digest = memory.digest(4000, now);
    const hash = String(Bun.hash(digest));
    if (digest && store.getValue(`digest:${key}`) !== hash) {
      lines.push(`[memory]\n${digest}`);
      store.setValue(`digest:${key}`, hash);
    }
    const pending = approvals.pending().filter((a) => a.conversationKey === key);
    if (pending.length) lines.push(`[waiting on the owner: ${pending.map((a) => a.summary).join("; ")}]`);
    for (const n of this.pendingNotes(key)) lines.push(`[${n}]`);
    return lines.join("\n");
  }

  async turn(opts: { key: string; kind: SessionKind; text: string; ownerTurn: boolean; proactive: Proactive; ack?: boolean }): Promise<TurnResult> {
    const { brain, line, store } = this.deps;
    store.setScope({ key: opts.key, kind: opts.kind, ownerTurn: opts.ownerTurn });
    this.raisedInTurn.delete(opts.key);
    const prompt = `${this.header(opts.key)}\n\n${opts.text}`;
    const run = during(this.deps.holds, `turn-${++this.turnCounter}`, () => brain.run({ key: opts.key, kind: opts.kind, text: prompt }));
    let acked = false;
    const budget = opts.ack
      ? setTimeout(() => {
          acked = true;
          this.text("on it").catch((e: unknown) => this.logError("ack", e));
        }, this.deps.replyBudgetMs ?? 20_000)
      : undefined;
    const typing = opts.ack ? this.keepTyping() : undefined;
    const result = await run.finally(() => {
      if (budget) clearTimeout(budget);
      typing?.stop();
    });
    store.setScope({ key: opts.key, kind: opts.kind, ownerTurn: false });
    try {
      await this.deliver(opts.key, result, opts.proactive, acked);
    } catch (error) {
      this.logError("deliver", error);
    } finally {
      await this.deps.replan();
    }
    return result;
  }

  /**
   * iMessage drops a typing bubble after a while and whenever a message is sent, so it is
   * sent again on a short timer until the turn ends.
   */
  private keepTyping(): { stop: () => void } {
    const { line } = this.deps;
    let failed = false;
    const start = () =>
      void line.typing(true).catch((e: unknown) => {
        if (!failed) this.logError("typing", e);
        failed = true;
      });
    start();
    const timer = setInterval(start, this.deps.typingRefreshMs ?? 12_000);
    return {
      stop: () => {
        clearInterval(timer);
        void line.typing(false).catch(() => undefined);
      },
    };
  }

  private async deliver(key: string, result: TurnResult, proactive: Proactive, acked: boolean): Promise<void> {
    if (result.kind === "auth_required") return this.authNotice();
    if (result.kind === "failed") {
      this.deps.audit.append({ kind: "error", conversationKey: OWNER_KEY, principal: "owner", detail: { message: result.message } });
      if (proactive === "requested") await this.text("something broke on my end, give me a minute and ask again");
      return;
    }
    const cleaned = cleanReply(result.text);
    if (cleaned.openLoop && key === OWNER_KEY) this.deps.store.addOpenLoop(cleaned.openLoop, this.now());
    if (cleaned.silent) {
      const waiting = this.deps.approvals.pending().some((a) => a.conversationKey === key);
      if (acked && !waiting) await this.text("done");
      return;
    }
    for (const bubble of cleaned.bubbles) await this.say(bubble, proactive);
    const { approvals } = this.deps;
    const raised = this.raisedInTurn.get(key);
    if (raised && approvals.get(raised)?.status === "pending") {
      approvals.markPrompted(raised);
      return;
    }
    // Kiro pointed Kartik at an approval he can no longer answer with a plain yes: put it last again.
    const waiting = approvals.pending().filter((a) => a.conversationKey === key).at(-1);
    if (waiting && !approvals.promptedToken() && cleaned.bubbles.some((b) => POINTS_AT_APPROVAL.test(b))) await this.requestApproval(waiting);
  }

  /**
   * Something that cannot wait for the brief. It goes out now, even in quiet hours when it
   * matters before morning (at most once a night), and is texted once more after 30 minutes
   * if Kartik has not answered. Anything else in quiet hours waits for the morning.
   */
  async alert(text: string, mattersBy?: Date): Promise<"sent" | "morning"> {
    const { owner, quietHours, store, audit } = this.deps;
    const now = this.now();
    const body = `urgent: ${text.replace(/^urgent:\s*/i, "")}`;
    if (isQuiet(now, owner.timezone, quietHours)) {
      const awake = nextAwake(now, owner.timezone, quietHours);
      const night = awake.toISOString().slice(0, 10);
      if (!mattersBy || mattersBy.getTime() > awake.getTime() || store.getValue("urgent:night") === night) {
        store.defer(body, awake);
        this.saveUrgent([...this.urgentQueue(), { text, at: awake.toISOString() }]);
        return "morning";
      }
      store.setValue("urgent:night", night);
    }
    await this.text(body);
    audit.append({ kind: "outbound", conversationKey: OWNER_KEY, principal: "owner", detail: { chars: body.length, proactive: "urgent" } });
    this.deps.memory.appendJournal(`Peril texted first: ${body.slice(0, 300)}`, now);
    this.saveUrgent([...this.urgentQueue(), { text, at: now.toISOString() }]);
    await this.deps.replan();
    return "sent";
  }

  private urgentQueue(): UrgentQueue {
    const raw = this.deps.store.getValue(URGENT_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as UrgentQueue) : [parsed as UrgentPending];
    } catch {
      return [];
    }
  }

  private saveUrgent(queue: UrgentQueue): void {
    this.deps.store.setValue(URGENT_KEY, queue.length ? JSON.stringify(queue) : undefined);
  }

  /** Text the owner. Messages Peril starts on its own wait out quiet hours. */
  async say(text: string, proactive: Proactive): Promise<void> {
    const { owner, quietHours, store, line, audit } = this.deps;
    const now = this.now();
    if (proactive === "initiative" && isQuiet(now, owner.timezone, quietHours)) {
      store.defer(text, nextAwake(now, owner.timezone, quietHours));
      return;
    }
    await this.text(text);
    audit.append({ kind: "outbound", conversationKey: OWNER_KEY, principal: "owner", detail: { chars: text.length, proactive } });
    if (proactive === "initiative") {
      this.deps.checkins?.sent(now);
      // What Peril raised on its own is the record the nightly review learns from; skills never need to journal it.
      this.deps.memory.appendJournal(`Peril texted first: ${text.slice(0, 300)}`, now);
    }
  }

  private async authNotice(): Promise<void> {
    const last = Number(this.deps.store.getValue(AUTH_NOTICE_KEY) ?? 0);
    if (this.now().getTime() - last < AUTH_NOTICE_EVERY_MS) return;
    this.deps.store.setValue(AUTH_NOTICE_KEY, String(this.now().getTime()));
    await this.text("my Kiro login expired. on your laptop run sprite console -s peril, then kiro-cli login --use-device-flow, and approve the code on your phone");
  }

  /** Called by the guard when a tool needs the owner's thumbs-up. */
  async requestApproval(approval: Approval, call?: { name: string; args: unknown; scope: string }): Promise<void> {
    if (call) {
      this.deps.store.rememberCall(approval.token, call);
      this.raisedInTurn.set(call.scope, approval.token);
    }
    const id = await this.deps.line.text(`ok to ${approval.summary}? 👍 to go ahead`);
    if (id) this.deps.store.linkApproval(id, approval.token);
    this.deps.approvals.markPrompted(approval.token);
  }

  // Deep work --------------------------------------------------------------------

  /** Hand a long job to a deep session and keep chatting. The result is texted when done. */
  startDeepTask(opts: { brief: string; tainted: boolean; proactive?: Proactive }): string {
    const key = `task:${this.now().getTime().toString(36)}${++this.deepCounter}`;
    if (opts.tainted) this.deps.store.taint(key, "handed off from a session that read outside content");
    const startedAt = this.now().toISOString();
    const brief = opts.brief.replace(/\s+/g, " ").slice(0, 120);
    this.saveTask({ key, brief, state: "running", startedAt });
    const work = this.turn({
      key,
      kind: "deep",
      text: `${opts.brief}\n\nWhen done, reply with one short text for ${this.deps.owner.name}. Send any file you made with send_file first.`,
      ownerTurn: false,
      proactive: opts.proactive ?? "requested",
    })
      .then((result) => {
        const said = result.kind === "reply" ? cleanReply(result.text).bubbles.join(" ") : "";
        const done: TaskRecord =
          result.kind === "reply"
            ? { key, brief, state: "done", startedAt, finishedAt: this.now().toISOString(), result: (said || "finished without a message").slice(0, 1500) }
            : { key, brief, state: "failed", startedAt, finishedAt: this.now().toISOString(), result: result.kind === "failed" ? result.message.slice(0, 300) : "Kiro needs signing in again" };
        this.saveTask(done);
        // The chat session never saw the deep session's words; this note is how it learns them.
        this.note(OWNER_KEY, `Background task ${key} (${brief}) ${done.state} at ${localTime(this.now(), this.deps.owner.timezone)}. ${done.state === "done" ? `It texted ${this.deps.owner.name}: ${done.result}` : `Reason: ${done.result}`}`);
      })
      .catch((e: unknown) => {
        this.saveTask({ key, brief, state: "failed", startedAt, finishedAt: this.now().toISOString(), result: e instanceof Error ? e.message : String(e) });
        this.logError("deep task", e);
      })
      .finally(() => {
        this.deps.brain.forget(key);
        this.background.delete(work);
      });
    this.background.add(work);
    return key;
  }

  // Wakes ----------------------------------------------------------------------

  /** Everything due at this minute, checked in code before any model call. One tick at a time. */
  onTick(): Promise<{ fired: string[] }> {
    if (this.ticking) return this.ticking;
    this.ticking = during(this.deps.holds, "tick", () => this.tick()).finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async tick(): Promise<{ fired: string[] }> {
    const { scheduler, store, owner, quietHours } = this.deps;
    const now = this.now();
    const fired: string[] = [];
    if (!isQuiet(now, owner.timezone, quietHours)) {
      for (const d of store.dueDeferred(now)) {
        store.dropDeferred(d.id);
        fired.push(`deferred:${d.id}`);
        await this.text(d.text).catch((e: unknown) => this.logError("deferred", e));
        // A text held overnight is still Peril speaking first: journal it, and count it unless it is an urgent alert.
        this.deps.memory.appendJournal(`Peril texted first: ${d.text.slice(0, 300)}`, now);
        if (!d.text.startsWith("urgent: ")) this.deps.checkins?.sent(now);
      }
    }
    try {
      if (this.deps.headsUps) {
        await this.deps.headsUps.sync(now).catch((e: unknown) => this.logError("agenda sync", e));
        for (const text of this.deps.headsUps.due(now)) {
          fired.push("heads-up");
          // A heads-up held until morning is useless, so quiet hours drop it.
          if (!isQuiet(now, owner.timezone, quietHours)) await this.text(text).catch((e: unknown) => this.logError("heads-up", e));
        }
      }
      for (const entry of scheduler.due(now)) {
        scheduler.markRan(entry.id, now);
        fired.push(`schedule:${entry.id}`);
        await this.fire(entry).catch((e: unknown) => this.logError(`schedule ${entry.id}`, e));
      }
    for (const outcome of (await this.deps.watchers?.runDue()) ?? []) {
      if (outcome.kind === "hit") {
        fired.push(`watcher:${outcome.watcher.id}`);
        await this.eventTurn({ id: `watch-${outcome.watcher.id}-${now.getTime()}`, source: `watcher ${outcome.watcher.id}`, body: `${outcome.watcher.description}\n${outcome.summary}`, instruction: "A watcher Kartik set up just matched. Text him one short message about it." });
      } else if (outcome.kind === "failed" && outcome.watcher.failures === 3) {
        this.note(OWNER_KEY, `Watcher ${outcome.watcher.id} (${outcome.watcher.description}) has failed 3 times: ${outcome.error}`);
      }
    }
    for (const outcome of (await this.deps.followUps?.check(now).catch((e: unknown) => (this.logError("follow-ups", e), []))) ?? []) {
      fired.push(`follow-up:${outcome.kind}:${outcome.watch.threadId}`);
      await this.onWatch(outcome).catch((e: unknown) => this.logError(`watch ${outcome.watch.threadId}`, e));
    }
    const queue = this.urgentQueue();
    const ripe = queue.filter((u) => now.getTime() - Date.parse(u.at) >= URGENT_RETRY_MS);
    if (ripe.length) {
      this.saveUrgent(queue.filter((u) => !ripe.includes(u)));
      for (const u of ripe) {
        fired.push("urgent-retry");
        await this.text(`still need you on this: ${u.text}`).catch((e: unknown) => this.logError("urgent retry", e));
      }
    }
    const loops = store.openLoops();
    const oldest = loops[0];
    if (oldest && now.getTime() - Date.parse(oldest.at) >= FOLLOW_UP_AFTER_MS) {
      store.clearOpenLoops();
      fired.push("follow-up");
      await this.turn({
        key: OWNER_KEY,
        kind: "chat",
        text: `[follow-up] About ${Math.round((now.getTime() - Date.parse(oldest.at)) / 3_600_000)} hours ago these were left open: ${loops.map((l) => l.topic).join("; ")}. If a check-in still makes sense, write one short text asking about it. Otherwise reply NOTHING.`,
        ownerTurn: false,
        proactive: "initiative",
      });
    }
    } finally {
      await this.deps.replan();
    }
    return { fired };
  }

  /** A reply wakes Kiro in an event session; a due or abandoned watch is a plain text from code. */
  private async onWatch(outcome: WatchOutcome): Promise<void> {
    const w = outcome.watch;
    const who = w.counterparts.join(", ") || "them";
    if (outcome.kind === "replied") {
      const m = outcome.message;
      const instruction =
        w.purpose === "scheduling"
          ? `A reply arrived on the scheduling thread "${w.subject}". Follow the scheduling skill's "Handle the reply" step: if a slot was accepted, book it with calendar_book and the guests (that asks Kartik); otherwise tell Kartik in one short text.`
          : `A reply arrived on "${w.subject}", a thread Peril was watching${w.note ? ` (${w.note})` : ""}. Tell Kartik in one short text who replied and what they need.`;
      await this.eventTurn({ id: `reply-${m.id}`, source: `reply from ${m.sender}`, body: `From: ${m.sender}\nSubject: ${m.subject}\n\n${m.preview}`, instruction });
      return;
    }
    const since = localTime(new Date(w.since), this.deps.owner.timezone);
    if (outcome.kind === "due") {
      this.note(OWNER_KEY, `Follow-up offered on thread ${w.threadId}, "${w.subject}" with ${who}. If Kartik says yes, draft a short nudge and send it with GMAIL_REPLY_TO_THREAD on that thread.`);
      await this.say(`no reply from ${who} on "${w.subject}" since ${since}. want me to send a nudge?`, "initiative");
      return;
    }
    await this.say(`still nothing from ${who} on "${w.subject}" after ${w.nudges} nudges, so I've stopped following it`, "initiative");
  }

  private async fire(entry: ScheduleEntry): Promise<void> {
    const prompt = entry.prompt.trim();
    if (prompt.toLowerCase().startsWith(SAY_PREFIX)) {
      await this.say(prompt.slice(SAY_PREFIX.length).trim(), "requested");
      return;
    }
    if (entry.name === "weekly-review") {
      // A goal review needs the strongest model, so it runs as a deep task, not a chat turn.
      const notes = this.deps.reviewNotes ? await this.deps.reviewNotes(this.now()).catch((e: unknown) => (this.logError("review notes", e), "")) : "";
      // Notes quote mail and ledger titles, so the review runs as a tainted deep session: no shell, no edits.
      this.startDeepTask({ brief: `[scheduled: weekly-review] ${prompt}${notes}`, tainted: true, proactive: "initiative" });
      return;
    }
    if (entry.name === "nightly") {
      this.deps.brain.forget(OWNER_KEY);
      this.deps.store.clearTaint(OWNER_KEY);
    }
    const skipped = entry.name === "briefing" ? this.deps.takeSkippedMail?.() : undefined;
    let extra = entry.name === "briefing" ? `\nRead the day with calendar_agenda and count mail with mail_search.${skipped ? ` [mail that came in without a ping since the last brief: ${skipped}]` : ""}` : "";
    const notes = entry.name === "briefing" && this.deps.briefingNotes ? await this.deps.briefingNotes(this.now()).catch((e: unknown) => (this.logError("briefing notes", e), undefined)) : undefined;
    if (notes?.text) {
      extra += notes.text;
      // The notes quote mail subjects and senders, so the session that reads them is tainted.
      this.deps.store.taint(OWNER_KEY, "morning brief notes");
    }
    if (entry.name === "nightly" && this.deps.nightlyNotes) extra += this.deps.nightlyNotes(this.now());
    const result = await this.turn({ key: OWNER_KEY, kind: "chat", text: `[scheduled: ${entry.name ?? entry.id}] ${prompt}${extra}`, ownerTurn: false, proactive: "initiative" });
    // A due item counts as mentioned only when a brief actually went out.
    if (notes && result.kind === "reply" && cleanReply(result.text).bubbles.length > 0) notes.delivered();
  }

  /**
   * An outside event (watcher hit, important email, calendar change) gets a fresh,
   * disposable session with a tool-call cap, so the main conversation never sees the raw text.
   */
  async eventTurn(opts: { id: string; source: string; body: string; instruction: string }): Promise<void> {
    const key = `event:${opts.id}`;
    this.deps.store.taint(key, opts.source);
    try {
      await this.turn({
        key,
        kind: "event",
        text: `${opts.instruction} If he doesn't need to know now, reply NOTHING.\n\n${wrapExternal({ source: opts.source, body: opts.body, owner: this.deps.owner.name })}`,
        ownerTurn: false,
        proactive: "initiative",
      });
    } finally {
      this.deps.brain.forget(key);
    }
  }

  /** The earliest moment anything is due, for the wake planner. */
  nextDue(): Date | undefined {
    const { scheduler, store } = this.deps;
    const times: number[] = [];
    for (const e of scheduler.list()) if (e.enabled && e.nextRunAt) times.push(Date.parse(e.nextRunAt));
    const deferred = store.nextDeferred();
    if (deferred) times.push(deferred.getTime());
    const loop = store.openLoops()[0];
    if (loop) times.push(Date.parse(loop.at) + FOLLOW_UP_AFTER_MS);
    for (const u of this.urgentQueue()) times.push(Date.parse(u.at) + URGENT_RETRY_MS);
    const watcher = this.deps.watchers?.nextDue();
    if (watcher) times.push(watcher.getTime());
    const thread = this.deps.followUps?.nextDue();
    if (thread) times.push(thread.getTime());
    const headsUp = this.deps.headsUps?.nextDue(this.now());
    if (headsUp) times.push(headsUp.getTime());
    return times.length ? new Date(Math.min(...times)) : undefined;
  }
}

function kindFor(key: string): SessionKind {
  return key.startsWith("task:") ? "deep" : key.startsWith("event:") ? "event" : "chat";
}

/**
 * Open loops, found in code before the morning brief: people waiting on a reply from Kartik,
 * and whether Peril's own check-ins get answered. Two Gmail calls a day; no model call.
 */
import type { MailApi, MessageRow } from "@peril/tools-mcp";

const BULK_SENDER = /(no-?reply|do-?not-?reply|notifications?|mailer|newsletter|updates|alerts?|news|info|support|billing|receipts?|team|hello|marketing)@/i;
const BULK_NAME = /\b(digest|suggested|newsletter|weekly|daily|community|notifications?|updates?|recommended|spaces)\b/i;
const HOUR_MS = 60 * 60 * 1000;

export interface Waiting {
  sender: string;
  subject: string;
  threadId: string;
  hours: number;
  asks: boolean;
}

function address(from: string): string {
  return (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
}

/**
 * Threads in the primary inbox whose newest message is from a person, not Kartik, with no
 * reply from him after it. Questions first, then the longest wait.
 */
export async function waitingOnKartik(mail: Pick<MailApi, "page">, owner: string, now: Date, days = 7): Promise<Waiting[]> {
  const [inbox, sent] = await Promise.all([
    mail.page(`in:inbox category:primary newer_than:${days}d -from:me`, undefined, 100),
    mail.page("in:sent newer_than:180d", undefined, 500),
  ]);
  // People Kartik has written to. A stranger counts only when the mail asks him something.
  const known = new Set(sent.rows.flatMap((r) => (r.to.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((a) => a.toLowerCase())));
  const lastSent = new Map<string, number>();
  for (const r of sent.rows) lastSent.set(r.threadId, Math.max(lastSent.get(r.threadId) ?? 0, Date.parse(r.at) || 0));
  const newest = new Map<string, MessageRow>();
  for (const r of inbox.rows) {
    const prev = newest.get(r.threadId);
    if (!prev || Date.parse(r.at) > Date.parse(prev.at)) newest.set(r.threadId, r);
  }
  const me = owner.toLowerCase();
  const out: Waiting[] = [];
  for (const r of newest.values()) {
    const from = address(r.sender);
    const at = Date.parse(r.at) || 0;
    const name = r.sender.replace(/\s*<[^>]+>/, "");
    if (!from || from === me || BULK_SENDER.test(from) || BULK_NAME.test(name)) continue;
    const asks = /\?/.test(`${r.subject} ${r.preview ?? ""}`);
    if (!known.has(from) && !asks) continue;
    if ((lastSent.get(r.threadId) ?? 0) > at) continue;
    const hours = Math.floor((now.getTime() - at) / HOUR_MS);
    if (hours < 6) continue;
    out.push({ sender: name || from, subject: r.subject, threadId: r.threadId, hours, asks });
  }
  return out.sort((a, b) => Number(b.asks) - Number(a.asks) || b.hours - a.hours).slice(0, 6);
}

export function waitingLine(w: Waiting): string {
  const age = w.hours >= 48 ? `${Math.floor(w.hours / 24)} days` : `${w.hours}h`;
  return `${w.sender}: "${w.subject}" (${age}${w.asks ? ", asks a question" : ""}, thread ${w.threadId})`;
}

export interface CheckinStore {
  getValue(k: string): string | undefined;
  setValue(k: string, v: string | undefined): void;
}

/**
 * The share of Peril's own check-ins that Kartik answers, per ISO week. The LangChain
 * proactive-agents write-up names this as the number to watch: it should rise as Peril
 * learns what is worth a text.
 */
export class Checkins {
  constructor(private readonly store: CheckinStore, private readonly windowMs = 12 * HOUR_MS) {}

  private week(d: Date): string {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return `${t.getUTCFullYear()}-W${String(Math.ceil(((t.getTime() - start.getTime()) / 86_400_000 + 1) / 7)).padStart(2, "0")}`;
  }

  private bump(key: string): void {
    this.store.setValue(key, String(Number(this.store.getValue(key) ?? 0) + 1));
  }

  /** Peril texted first. */
  sent(now: Date): void {
    // Several bubbles from one turn are one check-in.
    const open = Date.parse(this.store.getValue("checkin:open") ?? "");
    if (!open || now.getTime() - open > 10 * 60 * 1000) this.bump(`checkin:${this.week(now)}:sent`);
    this.store.setValue("checkin:open", now.toISOString());
  }

  /** Kartik texted. Counts as an answer once per open check-in inside the window. */
  replied(now: Date): void {
    const open = Date.parse(this.store.getValue("checkin:open") ?? "");
    if (!open || now.getTime() - open > this.windowMs) return;
    this.bump(`checkin:${this.week(new Date(open))}:answered`);
    this.store.setValue("checkin:open", undefined);
  }

  summary(now: Date): string {
    const w = this.week(now);
    const sent = Number(this.store.getValue(`checkin:${w}:sent`) ?? 0);
    const answered = Number(this.store.getValue(`checkin:${w}:answered`) ?? 0);
    return sent ? `This week Peril texted first ${sent} times and Kartik answered ${answered} within 12 hours.` : "";
  }
}

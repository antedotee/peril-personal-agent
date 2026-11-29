/**
 * Heads-ups before meetings, sent from code with no model. The agenda is re-read at most
 * every half hour, or at once when a calendar webhook says it changed. Each heads-up is
 * keyed by event id and start time, so a moved event gets a new one and a repeat tick
 * sends none.
 */
import type { CalEvent, CalendarApi } from "@peril/tools-mcp";
import { whenText } from "@peril/tools-mcp";

export const LEAD_MS = 10 * 60 * 1000;
export const SYNC_EVERY_MS = 30 * 60 * 1000;
export const MAX_PER_DAY = 12;
const AHEAD_MS = 24 * 60 * 60 * 1000;

export interface HeadsUpState {
  /** Keys of heads-ups already sent: `${eventId}@${start}`. */
  firstSight: (key: string) => boolean;
  get: (key: string) => string | undefined;
  set: (key: string, value: string | undefined) => void;
}

interface Upcoming {
  syncedAt: number;
  events: CalEvent[];
}

export function headsUpText(e: CalEvent, tz: string): string {
  const where = e.meetUrl ?? e.location ?? "";
  const time = whenText(e.start, e.end, tz).split(", ")[1] ?? "";
  return `${e.title} in 10 min (${time})${where ? `\n${where}` : ""}`;
}

/** Only events that need Kartik to go somewhere or join something get a heads-up. */
export function wantsHeadsUp(e: CalEvent): boolean {
  return !e.allDay && Boolean(e.meetUrl || e.location) && e.myResponse !== "declined";
}

export class HeadsUps {
  constructor(private readonly deps: { api: CalendarApi; state: HeadsUpState; tz: string }) {}

  private upcoming(): Upcoming {
    return JSON.parse(this.deps.state.get("agenda") ?? '{"syncedAt":0,"events":[]}') as Upcoming;
  }

  /** Re-read the next 24 hours when the copy is old or `force` says the calendar changed. */
  async sync(now: Date, force = false): Promise<void> {
    if (!force && now.getTime() - this.upcoming().syncedAt < SYNC_EVERY_MS) return;
    const events = await this.deps.api.list(now.toISOString(), new Date(now.getTime() + AHEAD_MS).toISOString());
    this.deps.state.set("agenda", JSON.stringify({ syncedAt: now.getTime(), events: events.filter(wantsHeadsUp) } satisfies Upcoming));
  }

  /** Heads-ups whose moment has come, each returned once. */
  due(now: Date): string[] {
    const day = now.toISOString().slice(0, 10);
    const sentToday = Number(this.deps.state.get(`headsups:${day}`) ?? 0);
    const out: string[] = [];
    for (const e of this.upcoming().events) {
      const start = Date.parse(e.start);
      if (now.getTime() < start - LEAD_MS || now.getTime() >= start) continue;
      if (sentToday + out.length >= MAX_PER_DAY) break;
      if (!this.deps.state.firstSight(`headsup:${e.id}@${e.start}`)) continue;
      out.push(headsUpText(e, this.deps.tz));
    }
    if (out.length) this.deps.state.set(`headsups:${day}`, String(sentToday + out.length));
    return out;
  }

  /** The next heads-up moment, and the next time the copy goes stale, for the wake planner. */
  nextDue(now: Date): Date | undefined {
    const { syncedAt, events } = this.upcoming();
    const times = events.map((e) => Date.parse(e.start) - LEAD_MS).filter((t) => t > now.getTime());
    // A meeting added without a webhook is picked up by the next resync, at most three hours later.
    if (syncedAt) times.push(syncedAt + SYNC_EVERY_MS * 6);
    return times.length ? new Date(Math.min(...times)) : undefined;
  }
}

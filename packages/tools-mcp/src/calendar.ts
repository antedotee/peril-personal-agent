/**
 * Calendar and Meet tools that read the day as compact rows, and write through calls the
 * guard can price: a hold Peril made with no guests is Peril's to move or remove, and
 * anything that reaches a guest waits for Kartik's thumbs-up with the old and new times.
 */
import { Database } from "bun:sqlite";
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool } from "@peril/core";
import { API, type ComposioTransport } from "./apps.js";

export interface Guest {
  email: string;
  response: string;
}

export interface CalEvent {
  id: string;
  title: string;
  /** RFC 3339 with offset, or YYYY-MM-DD for an all-day event. */
  start: string;
  end: string;
  allDay: boolean;
  guests: Guest[];
  myResponse?: string;
  organizerSelf: boolean;
  organizer?: string;
  meetUrl?: string;
  location?: string;
}

export function toCalEvent(raw: Record<string, unknown>): CalEvent {
  const when = (v: unknown) => (v ?? {}) as { dateTime?: string; date?: string };
  const start = when(raw.start);
  const end = when(raw.end);
  const attendees = Array.isArray(raw.attendees) ? (raw.attendees as Array<Record<string, unknown>>) : [];
  const me = attendees.find((a) => a.self === true);
  const organizer = (raw.organizer ?? {}) as { email?: string; self?: boolean };
  return {
    id: String(raw.id ?? ""),
    title: String(raw.summary ?? "(no title)"),
    start: start.dateTime ?? start.date ?? "",
    end: end.dateTime ?? end.date ?? "",
    allDay: !start.dateTime,
    guests: attendees.filter((a) => a.self !== true).map((a) => ({ email: String(a.email ?? ""), response: String(a.responseStatus ?? "needsAction") })),
    ...(me ? { myResponse: String(me.responseStatus ?? "needsAction") } : {}),
    organizerSelf: organizer.self === true,
    ...(organizer.email ? { organizer: organizer.email } : {}),
    ...(typeof raw.hangoutLink === "string" ? { meetUrl: raw.hangoutLink } : {}),
    ...(typeof raw.location === "string" && raw.location ? { location: raw.location } : {}),
  };
}

/** Pairs of timed events whose times cross. */
export function overlapsOf(events: readonly CalEvent[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const timed = events.filter((e) => !e.allDay).map((e) => ({ e, s: Date.parse(e.start), t: Date.parse(e.end) }));
  for (const a of timed) {
    for (const b of timed) {
      if (a.e.id !== b.e.id && a.s < b.t && b.s < a.t) out.set(a.e.id, [...(out.get(a.e.id) ?? []), b.e.title]);
    }
  }
  return out;
}

function clock(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(d).replace(" ", "").toLowerCase();
}

function day(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d).replace(",", "");
}

/** "Tue 1 Dec, 3:00pm to 3:30pm IST". Naive times are read in `tz`. */
export function whenText(start: string, end: string, tz: string, zoneLabel = "IST"): string {
  const s = parseLocal(start, tz);
  const e = parseLocal(end, tz);
  if (!s) return start;
  return `${day(s, tz)}, ${clock(s, tz)}${e ? ` to ${clock(e, tz)}` : ""} ${zoneLabel}`;
}

/** Parse an RFC 3339 time, or a naive local time in `tz`. */
export function parseLocal(value: string, tz: string): Date | undefined {
  if (!value) return undefined;
  if (/[zZ]|[+-]\d\d:\d\d$/.test(value)) return new Date(value);
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return undefined;
  const guess = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0));
  const offset = tzOffsetMs(new Date(guess), tz);
  return new Date(guess - offset);
}

function tzOffsetMs(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute")) - Math.floor(at.getTime() / 60000) * 60000;
}

/** Naive local time "YYYY-MM-DDTHH:MM:SS" in `tz`, the form Composio wants with `timezone`. */
export function naive(d: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}:${get("second")}`;
}

/** The events Peril has seen, and whether it made them itself with no guests. */
export class CalendarStore {
  private readonly db: Database;

  constructor(opts: { path: string }) {
    this.db = new Database(opts.path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS calendar_events (id TEXT PRIMARY KEY, event TEXT NOT NULL, own INTEGER NOT NULL DEFAULT 0, seen_at TEXT NOT NULL)");
  }

  remember(e: CalEvent, opts: { own?: boolean } = {}): void {
    this.db
      .query("INSERT INTO calendar_events (id, event, own, seen_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET event = ?2, own = MAX(own, ?3), seen_at = ?4")
      .run(e.id, JSON.stringify(e), opts.own ? 1 : 0, new Date().toISOString());
  }

  get(id: string): { event: CalEvent; own: boolean } | undefined {
    const row = this.db.query<{ event: string; own: number }, [string]>("SELECT event, own FROM calendar_events WHERE id = ?").get(id.trim());
    return row ? { event: JSON.parse(row.event) as CalEvent, own: row.own === 1 } : undefined;
  }

  /** A hold Peril made that still has no guests: Peril may move or remove it without asking. */
  isOwnHold(id: string): boolean {
    const found = this.get(id);
    return Boolean(found?.own && found.event.guests.length === 0);
  }
}

export interface CalendarApi {
  list(fromIso: string, toIso: string): Promise<CalEvent[]>;
  get(id: string): Promise<CalEvent>;
  create(args: Record<string, unknown>): Promise<CalEvent>;
  patch(id: string, args: Record<string, unknown>): Promise<CalEvent>;
  remove(id: string, notify: boolean): Promise<void>;
  freeBusy(calendars: string[], fromNaive: string, toNaive: string, tz: string): Promise<Record<string, { busy: Array<{ start: string; end: string }>; error?: string }>>;
  createMeet(): Promise<string>;
}

export function composioCalendar(opts: { transport: ComposioTransport; userId: string }): CalendarApi {
  const run = async (slug: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const out = (await opts.transport.request({ method: "POST", path: `${API}/tools/execute/${slug}`, body: { user_id: opts.userId, arguments: args } })) as { successful?: boolean; error?: unknown; data?: unknown };
    if (out.successful === false) throw new Error(`${slug}: ${String(out.error ?? "failed")}`);
    return (out.data ?? {}) as Record<string, unknown>;
  };
  const eventOf = (data: Record<string, unknown>): CalEvent => toCalEvent((data.response_data ?? data.event ?? data) as Record<string, unknown>);
  return {
    async list(fromIso, toIso) {
      const data = await run("GOOGLECALENDAR_EVENTS_LIST", { calendarId: "primary", timeMin: fromIso, timeMax: toIso, singleEvents: true, orderBy: "startTime", maxResults: 100 });
      const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
      return items.filter((i) => i.status !== "cancelled").map(toCalEvent);
    },
    async get(id) {
      return eventOf(await run("GOOGLECALENDAR_EVENTS_GET", { calendar_id: "primary", event_id: id }));
    },
    async create(args) {
      return eventOf(await run("GOOGLECALENDAR_CREATE_EVENT", { calendar_id: "primary", ...args }));
    },
    async patch(id, args) {
      return eventOf(await run("GOOGLECALENDAR_PATCH_EVENT", { calendar_id: "primary", event_id: id, ...args }));
    },
    async remove(id, notify) {
      await run("GOOGLECALENDAR_DELETE_EVENT", { calendar_id: "primary", event_id: id, send_updates: notify ? "all" : "none" });
    },
    async freeBusy(calendars, fromNaive, toNaive, tz) {
      const data = await run("GOOGLECALENDAR_FIND_FREE_SLOTS", { items: calendars, time_min: fromNaive, time_max: toNaive, timezone: tz });
      const cals = (data.calendars ?? {}) as Record<string, { busy?: Array<{ start: string; end: string }>; errors?: unknown }>;
      return Object.fromEntries(Object.entries(cals).map(([k, v]) => [k, { busy: v.busy ?? [], ...(v.errors ? { error: JSON.stringify(v.errors).slice(0, 120) } : {}) }]));
    },
    async createMeet() {
      const data = await run("GOOGLEMEET_CREATE_MEET", {});
      const uri = data.meetingUri ?? (data.response_data as { meetingUri?: unknown } | undefined)?.meetingUri;
      if (typeof uri !== "string") throw new Error("GOOGLEMEET_CREATE_MEET returned no meetingUri");
      return uri;
    },
  };
}

/** Free windows of at least `minutes` inside [from, to) that no calendar marks busy. */
export function freeWindows(from: Date, to: Date, busy: ReadonlyArray<{ start: string; end: string }>, minutes: number): Array<{ start: Date; end: Date }> {
  const spans = busy.map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end) })).filter((b) => b.e > from.getTime() && b.s < to.getTime()).sort((a, b) => a.s - b.s);
  const out: Array<{ start: Date; end: Date }> = [];
  let cursor = from.getTime();
  for (const b of spans) {
    if (b.s - cursor >= minutes * 60_000) out.push({ start: new Date(cursor), end: new Date(b.s) });
    cursor = Math.max(cursor, b.e);
  }
  if (to.getTime() - cursor >= minutes * 60_000) out.push({ start: new Date(cursor), end: to });
  return out;
}

function guestList(guests: readonly Guest[]): string {
  return guests.map((g) => g.email).join(", ");
}

function eventLine(e: CalEvent, tz: string, overlaps: readonly string[] = []): string {
  const when = e.allDay ? `${e.start} all day` : whenText(e.start, e.end, tz);
  const yes = e.guests.filter((g) => g.response === "accepted").length;
  const guests = e.guests.length ? `${e.guests.length} guest${e.guests.length === 1 ? "" : "s"} (${yes} accepted)` : "no guests";
  const parts = [e.id, when, e.title, guests];
  if (!e.organizerSelf && e.organizer) parts.push(`invited by ${e.organizer}, you: ${e.myResponse ?? "needsAction"}`);
  if (e.meetUrl) parts.push(e.meetUrl);
  if (e.location) parts.push(e.location);
  if (overlaps.length) parts.push(`overlaps ${overlaps.join(", ")}`);
  return parts.join(" | ");
}

const RESPONSES = { accept: "accepted", decline: "declined", tentative: "tentative" } as const;

export function calendarTools(opts: { api: CalendarApi; store: CalendarStore; tz: string; now?: () => Date }): RegisteredTool[] {
  const { api, store, tz } = opts;
  const now = opts.now ?? (() => new Date());

  const agenda = defineTool({
    name: "calendar_agenda",
    label: "Read the calendar",
    description: "Kartik's events for a day or a few days, one line each with local times, guests and their answers, Meet links, locations, invites he has not answered, and overlaps. Use for 'what's my day' and before booking.",
    parameters: Type.Object({
      date: Type.Optional(Type.String({ description: "YYYY-MM-DD in Kartik's timezone. Default today." })),
      days: Type.Optional(Type.Number({ description: "How many days from date, 1 to 14. Default 1." })),
    }),
    meta: { capabilities: ["calendar.read"], group: "apps", describe: (a) => `read calendar ${String((a as { date?: unknown }).date ?? "today")}` },
    execute: async ({ date, days }) => {
      const first = parseLocal(`${date ?? naive(now(), tz).slice(0, 10)}T00:00`, tz)!;
      const span = Math.max(1, Math.min(14, Math.round(days ?? 1)));
      const last = new Date(first.getTime() + span * 86_400_000);
      const events = await api.list(first.toISOString(), last.toISOString());
      for (const e of events) store.remember(e);
      const overlaps = overlapsOf(events);
      const head = `${events.length} event${events.length === 1 ? "" : "s"} from ${day(first, tz)}${span > 1 ? ` for ${span} days` : ""}.`;
      return textResult([head, ...(events.length ? ["id | when | title | guests | ..."] : []), ...events.map((e) => eventLine(e, tz, overlaps.get(e.id)))].join("\n"));
    },
  });

  const findTime = defineTool({
    name: "calendar_find_time",
    label: "Find a free time",
    description: "Find free windows of a given length between two local times, on Kartik's calendar and on any guest calendar Google lets Peril see. Pass working hours as the from and to of each day you search.",
    parameters: Type.Object({
      minutes: Type.Number({ description: "Length of the meeting" }),
      from: Type.String({ description: "Local start, YYYY-MM-DDTHH:MM" }),
      to: Type.String({ description: "Local end, YYYY-MM-DDTHH:MM" }),
      guests: Type.Optional(Type.Array(Type.String())),
    }),
    meta: { capabilities: ["calendar.freebusy"], group: "apps", describe: (a) => `find ${String((a as { minutes?: unknown }).minutes ?? "")} min` },
    execute: async ({ minutes, from, to, guests }) => {
      const start = parseLocal(from, tz);
      const end = parseLocal(to, tz);
      if (!start || !end || end <= start) return { content: [{ type: "text", text: "from and to must be local times, YYYY-MM-DDTHH:MM, with to after from." }], isError: true };
      const cals = await api.freeBusy(["primary", ...(guests ?? [])], naive(start, tz), naive(end, tz), tz);
      const unseen = Object.entries(cals).filter(([, v]) => v.error).map(([k]) => k);
      const windows = freeWindows(start, end, Object.values(cals).flatMap((v) => v.busy), minutes).slice(0, 6);
      return textResult(
        [
          windows.length ? `Free for ${minutes} min:` : `No free ${minutes}-minute window between ${whenText(from, to, tz)}.`,
          ...windows.map((w) => `- ${whenText(w.start.toISOString(), w.end.toISOString(), tz)}`),
          ...(unseen.length ? [`Could not see the calendars of ${unseen.join(", ")}; only Kartik's was checked for them.`] : []),
        ].join("\n"),
      );
    },
  });

  const book = defineTool({
    name: "calendar_book",
    label: "Book time",
    description: "Put an event on Kartik's calendar. With no guests it is a hold and runs at once. With guests it sends them invites and waits for Kartik's thumbs-up. meet adds a Google Meet link (default: on when there are guests).",
    parameters: Type.Object({
      title: Type.String(),
      start: Type.String({ description: "Local start, YYYY-MM-DDTHH:MM" }),
      minutes: Type.Optional(Type.Number({ description: "Length, default 30" })),
      guests: Type.Optional(Type.Array(Type.String({ description: "Guest email" }))),
      meet: Type.Optional(Type.Boolean()),
      description: Type.Optional(Type.String()),
      location: Type.Optional(Type.String()),
    }),
    meta: { capabilities: ["calendar.write"], group: "apps", describe: (a) => bookingText(a, tz) },
    execute: async ({ title, start, minutes, guests, meet, description, location }) => {
      const s = parseLocal(start, tz);
      if (!s) return { content: [{ type: "text", text: "start must be a local time, YYYY-MM-DDTHH:MM." }], isError: true };
      const e = new Date(s.getTime() + (minutes ?? 30) * 60_000);
      const invited = guests ?? [];
      const withMeet = meet ?? invited.length > 0;
      let event = await api.create({
        summary: title,
        start_datetime: naive(s, tz),
        end_datetime: naive(e, tz),
        timezone: tz,
        attendees: invited,
        send_updates: invited.length ? "all" : "none",
        create_meeting_room: withMeet,
        ...(description ? { description } : {}),
        ...(location ? { location } : {}),
      });
      if (withMeet && !event.meetUrl) {
        const link = await api.createMeet();
        event = await api.patch(event.id, { location: link, send_updates: invited.length ? "all" : "none" });
        event = { ...event, meetUrl: link };
      }
      store.remember(event, { own: invited.length === 0 });
      return textResult(`Booked: ${eventLine(event, tz)}`);
    },
  });

  const change = defineTool({
    name: "calendar_change",
    label: "Change an event",
    description: "Move, retitle or change the guests of an event by id. A hold Peril made with no guests changes at once; anything with guests notifies them and waits for Kartik's thumbs-up.",
    parameters: Type.Object({
      eventId: Type.String(),
      start: Type.Optional(Type.String({ description: "New local start, YYYY-MM-DDTHH:MM" })),
      minutes: Type.Optional(Type.Number({ description: "New length; default keeps the old length" })),
      title: Type.Optional(Type.String()),
      addGuests: Type.Optional(Type.Array(Type.String())),
      removeGuests: Type.Optional(Type.Array(Type.String())),
    }),
    meta: { capabilities: ["calendar.write"], group: "apps", describe: (a) => changeText(store, a, tz) },
    execute: async ({ eventId, start, minutes, title, addGuests, removeGuests }) => {
      const before = await api.get(eventId);
      const args: Record<string, unknown> = {};
      if (start) {
        const s = parseLocal(start, tz);
        if (!s) return { content: [{ type: "text", text: "start must be a local time, YYYY-MM-DDTHH:MM." }], isError: true };
        const length = minutes ?? (Date.parse(before.end) - Date.parse(before.start)) / 60_000;
        args.start_time = s.toISOString();
        args.end_time = new Date(s.getTime() + length * 60_000).toISOString();
      }
      if (title) args.summary = title;
      if (addGuests?.length || removeGuests?.length) {
        const drop = new Set((removeGuests ?? []).map((g) => g.toLowerCase()));
        args.attendees = [...new Set([...before.guests.map((g) => g.email).filter((g) => !drop.has(g.toLowerCase())), ...(addGuests ?? [])])];
      }
      if (Object.keys(args).length === 0) return { content: [{ type: "text", text: "Nothing to change." }], isError: true };
      const after = await api.patch(eventId, { ...args, send_updates: before.guests.length || addGuests?.length ? "all" : "none" });
      store.remember(after);
      return textResult(`Changed: ${eventLine(after, tz)}`);
    },
  });

  const cancel = defineTool({
    name: "calendar_cancel",
    label: "Cancel an event",
    description: "Cancel an event by id. A hold Peril made with no guests goes at once; an event with guests sends them a cancellation and waits for Kartik's thumbs-up. Events someone else organizes: decline with calendar_respond instead.",
    parameters: Type.Object({ eventId: Type.String() }),
    meta: { capabilities: ["calendar.write"], group: "apps", describe: (a) => cancelText(store, a, tz) },
    execute: async ({ eventId }) => {
      const before = await api.get(eventId);
      if (!before.organizerSelf) return { content: [{ type: "text", text: `${before.title} is organized by ${before.organizer ?? "someone else"}. Decline it with calendar_respond instead.` }], isError: true };
      await api.remove(eventId, before.guests.length > 0);
      return textResult(`Cancelled: ${before.title}, ${whenText(before.start, before.end, tz)}${before.guests.length ? `, and told ${guestList(before.guests)}` : ""}.`);
    },
  });

  const respond = defineTool({
    name: "calendar_respond",
    label: "Answer an invite",
    description: "Accept, decline or tentatively accept an invite by event id. Waits for Kartik's thumbs-up; the organizer is told.",
    parameters: Type.Object({ eventId: Type.String(), response: Type.Union([Type.Literal("accept"), Type.Literal("decline"), Type.Literal("tentative")]) }),
    meta: { capabilities: ["calendar.write"], group: "apps", describe: (a) => respondText(store, a, tz) },
    execute: async ({ eventId, response }) => {
      const after = await api.patch(eventId, { rsvp_response: RESPONSES[response as keyof typeof RESPONSES], send_updates: "all" });
      store.remember(after);
      return textResult(`Answered ${response}: ${after.title}, ${whenText(after.start, after.end, tz)}.`);
    },
  });

  const meetLink = defineTool({
    name: "meet_create",
    label: "Make a Meet link",
    description: "Make a Google Meet link with no calendar event. Runs at once.",
    parameters: Type.Object({}),
    meta: { capabilities: ["calendar.write"], group: "apps", describe: () => "make a Meet link" },
    execute: async () => textResult(await api.createMeet()),
  });

  return [agenda, findTime, book, change, cancel, respond, meetLink];
}

function field(args: unknown, key: string): unknown {
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
}

export function bookingText(args: unknown, tz: string): string {
  const title = String(field(args, "title") ?? "event");
  const start = String(field(args, "start") ?? "");
  const minutes = Number(field(args, "minutes") ?? 30);
  const guests = (field(args, "guests") as string[] | undefined) ?? [];
  const s = parseLocal(start, tz);
  const when = s ? whenText(s.toISOString(), new Date(s.getTime() + minutes * 60_000).toISOString(), tz) : start;
  const meet = (field(args, "meet") as boolean | undefined) ?? guests.length > 0;
  return guests.length ? `invite ${guests.join(", ")} to "${title}", ${when}${meet ? ", with a Meet link" : ""}` : `hold "${title}", ${when}`;
}

export function changeText(store: CalendarStore, args: unknown, tz: string): string {
  const id = String(field(args, "eventId") ?? "");
  const known = store.get(id)?.event;
  const parts: string[] = [];
  const start = field(args, "start") as string | undefined;
  if (start && known) {
    const length = Number(field(args, "minutes") ?? (Date.parse(known.end) - Date.parse(known.start)) / 60_000);
    const s = parseLocal(start, tz);
    if (s) parts.push(`move "${known.title}" from ${whenText(known.start, known.end, tz)} to ${whenText(s.toISOString(), new Date(s.getTime() + length * 60_000).toISOString(), tz)}`);
  } else if (start) parts.push(`move event ${id} to ${start}`);
  const title = field(args, "title");
  if (title) parts.push(`rename it "${String(title)}"`);
  const add = field(args, "addGuests") as string[] | undefined;
  if (add?.length) parts.push(`invite ${add.join(", ")}`);
  const remove = field(args, "removeGuests") as string[] | undefined;
  if (remove?.length) parts.push(`remove ${remove.join(", ")}`);
  const guests = known?.guests ?? [];
  if (guests.length) parts.push(`notifies ${guestList(guests)}`);
  return parts.join(", ") || `change event ${id}`;
}

export function cancelText(store: CalendarStore, args: unknown, tz: string): string {
  const id = String(field(args, "eventId") ?? "");
  const known = store.get(id)?.event;
  if (!known) return `cancel event ${id}`;
  return `cancel "${known.title}", ${whenText(known.start, known.end, tz)}${known.guests.length ? `, and send a cancellation to ${guestList(known.guests)}` : ""}`;
}

export function respondText(store: CalendarStore, args: unknown, tz: string): string {
  const id = String(field(args, "eventId") ?? "");
  const response = String(field(args, "response") ?? "answer");
  const known = store.get(id)?.event;
  if (!known) return `${response} invite ${id}`;
  return `${response} ${known.organizer ? `${known.organizer}'s` : "the"} invite "${known.title}", ${whenText(known.start, known.end, tz)}`;
}

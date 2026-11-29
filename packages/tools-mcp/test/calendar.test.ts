import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalStore, AuditLog, PolicyEngine, ReceiptStore, StateDir, ToolRegistry, perilPolicy, type Approval, type Principal } from "@peril/core";
import { CalendarStore, calendarTools, freeWindows, naive, overlapsOf, parseLocal, whenText, type CalEvent, type CalendarApi } from "../src/calendar.js";
import { makeClassifier } from "../src/classify.js";
import { Guard, type Scope, type ScopeState } from "../src/guard.js";

const TZ = "Asia/Kolkata";
const owner: Principal = { kind: "owner", id: "owner", tier: "owner", displayName: "Kartik" };

describe("calendar times", () => {
  it("reads naive local times in Kartik's zone and writes them back", () => {
    const at = parseLocal("2026-12-01T15:00", TZ)!;
    expect(at.toISOString()).toBe("2026-12-01T09:30:00.000Z");
    expect(naive(at, TZ)).toBe("2026-12-01T15:00:00");
    expect(whenText("2026-12-01T15:00", "2026-12-01T15:30", TZ)).toBe("Tue 1 Dec, 3:00pm to 3:30pm IST");
  });

  it("finds overlaps and free windows", () => {
    const ev = (id: string, s: string, e: string): CalEvent => ({ id, title: id, start: s, end: e, allDay: false, guests: [], organizerSelf: true });
    expect(overlapsOf([ev("dentist", "2026-12-01T14:30:00+05:30", "2026-12-01T15:30:00+05:30"), ev("hold", "2026-12-01T14:00:00+05:30", "2026-12-01T15:00:00+05:30"), ev("dinner", "2026-12-01T19:00:00+05:30", "2026-12-01T21:00:00+05:30")]).get("dentist")).toEqual(["hold"]);
    const free = freeWindows(parseLocal("2026-12-01T10:00", TZ)!, parseLocal("2026-12-01T13:00", TZ)!, [{ start: "2026-12-01T10:30:00+05:30", end: "2026-12-01T12:00:00+05:30" }], 30);
    expect(free.map((w) => [naive(w.start, TZ).slice(11, 16), naive(w.end, TZ).slice(11, 16)])).toEqual([["10:00", "10:30"], ["12:00", "13:00"]]);
  });
});

class FakeCalendar implements CalendarApi {
  readonly events = new Map<string, CalEvent>();
  readonly calls: string[] = [];
  meetOnCreate = true;
  private n = 0;
  async list() { return [...this.events.values()]; }
  async get(id: string) { return this.events.get(id)!; }
  async create(args: Record<string, unknown>) {
    this.calls.push(`create send=${String(args.send_updates)} meet=${String(args.create_meeting_room)}`);
    const tz = String(args.timezone);
    const e: CalEvent = {
      id: `ev${++this.n}`,
      title: String(args.summary),
      start: parseLocal(String(args.start_datetime), tz)!.toISOString(),
      end: parseLocal(String(args.end_datetime), tz)!.toISOString(),
      allDay: false,
      guests: ((args.attendees as string[]) ?? []).map((email) => ({ email, response: "needsAction" })),
      organizerSelf: true,
      ...(args.create_meeting_room && this.meetOnCreate ? { meetUrl: "https://meet.google.com/aaa-bbbb-ccc" } : {}),
    };
    this.events.set(e.id, e);
    return e;
  }
  async patch(id: string, args: Record<string, unknown>) {
    this.calls.push(`patch ${id} ${Object.keys(args).sort().join(",")}`);
    const e = { ...this.events.get(id)! };
    if (args.start_time) e.start = String(args.start_time);
    if (args.end_time) e.end = String(args.end_time);
    if (Array.isArray(args.attendees)) e.guests = (args.attendees as string[]).map((email) => ({ email, response: "needsAction" }));
    this.events.set(id, e);
    return e;
  }
  async remove(id: string, notify: boolean) {
    this.calls.push(`remove ${id} notify=${notify}`);
    this.events.delete(id);
  }
  async freeBusy() { return { primary: { busy: [] } }; }
  async createMeet() {
    this.calls.push("createMeet");
    return "https://meet.google.com/xyz-abcd-efg";
  }
}

class Scopes implements ScopeState {
  get(key: string): Scope { return { key, kind: "chat", ownerTurn: true }; }
  isTainted() { return false; }
  taint() {}
}

function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peril-cal-"));
  const state = new StateDir(root);
  state.ensure();
  const cal = new FakeCalendar();
  const store = new CalendarStore({ path: path.join(root, "peril.db") });
  const registry = new ToolRegistry();
  registry.registerMany(calendarTools({ api: cal, store, tz: TZ }));
  const asked: Approval[] = [];
  const approvals = new ApprovalStore(state);
  const guard = new Guard({
    registry,
    policy: new PolicyEngine(perilPolicy()),
    approvals,
    audit: new AuditLog(state),
    receipts: new ReceiptStore({ path: path.join(root, "peril.db") }),
    state,
    scopes: new Scopes(),
    owner,
    classify: makeClassifier({ toolkits: ["googlecalendar"], calendar: store }),
    requestApproval: async (a) => void asked.push(a),
  });
  const call = async (name: string, args: unknown) => {
    const out = await guard.call({ name, args, scope: "owner" });
    return out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  };
  return { cal, store, asked, approvals, call };
}

describe("calendar tools", () => {
  it("holds time at once with no Meet link, and removes its own hold at once", async () => {
    const r = rig();
    const out = await r.call("calendar_book", { title: "Deep work", start: "2026-11-30T16:00", minutes: 60 });
    expect(out).toContain("Booked: ev1 | Mon 30 Nov, 4:00pm to 5:00pm IST | Deep work | no guests");
    expect(r.cal.calls[0]).toBe("create send=none meet=false");
    expect(await r.call("calendar_cancel", { eventId: "ev1" })).toContain("Cancelled: Deep work");
    expect(r.asked).toHaveLength(0);
  });

  it("asks before inviting anyone, with the guests, the local time and the Meet link in the text", async () => {
    const r = rig();
    expect(await r.call("calendar_book", { title: "Call", start: "2026-12-01T15:00", guests: ["rahul@example.com"] })).toContain("Waiting");
    expect(r.asked[0]?.summary).toBe('invite rahul@example.com to "Call", Tue 1 Dec, 3:00pm to 3:30pm IST, with a Meet link');
    expect(r.cal.calls).toHaveLength(0);
  });

  it("adds a standalone Meet link when the calendar did not attach one", async () => {
    const r = rig();
    r.cal.meetOnCreate = false;
    const out = await r.call("calendar_book", { title: "Sync", start: "2026-12-02T11:00", meet: true });
    expect(r.cal.calls).toEqual(["create send=none meet=true", "createMeet", "patch ev1 location,send_updates"]);
    expect(out).toContain("https://meet.google.com/xyz-abcd-efg");
  });

  it("shows the old and new time and who is told before moving an event with guests", async () => {
    const r = rig();
    const e: CalEvent = { id: "g1", title: "Review", start: "2026-12-03T10:00:00+05:30", end: "2026-12-03T11:00:00+05:30", allDay: false, guests: [{ email: "lena@acme.com", response: "accepted" }], organizerSelf: true };
    r.cal.events.set("g1", e);
    r.store.remember(e);
    expect(await r.call("calendar_change", { eventId: "g1", start: "2026-12-04T16:00" })).toContain("Waiting");
    expect(r.asked[0]?.summary).toBe('move "Review" from Thu 3 Dec, 10:00am to 11:00am IST to Fri 4 Dec, 4:00pm to 5:00pm IST, notifies lena@acme.com');
    expect(await r.call("calendar_cancel", { eventId: "g1" })).toContain("Waiting");
    expect(r.asked[1]?.summary).toContain("send a cancellation to lena@acme.com");
  });

  it("asks before adding a guest to its own hold", async () => {
    const r = rig();
    await r.call("calendar_book", { title: "Focus", start: "2026-11-30T09:00" });
    expect(await r.call("calendar_change", { eventId: "ev1", addGuests: ["x@y.com"] })).toContain("Waiting");
    expect(await r.call("calendar_change", { eventId: "ev1", start: "2026-11-30T10:00" })).toContain("Changed");
  });
});

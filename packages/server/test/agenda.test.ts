import { describe, expect, it } from "bun:test";
import type { CalEvent, CalendarApi } from "@peril/tools-mcp";
import { HeadsUps, LEAD_MS, MAX_PER_DAY, headsUpText } from "../src/agenda.js";

const TZ = "Asia/Kolkata";
const at = (iso: string) => new Date(iso);
const ev = (id: string, start: string, extra: Partial<CalEvent> = {}): CalEvent => ({
  id,
  title: id,
  start,
  end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
  allDay: false,
  guests: [],
  organizerSelf: true,
  meetUrl: "https://meet.google.com/aaa-bbbb-ccc",
  ...extra,
});

function rig(events: CalEvent[]) {
  const kv = new Map<string, string>();
  const seen = new Set<string>();
  let lists = 0;
  const api = { list: async () => (lists++, events) } as unknown as CalendarApi;
  const h = new HeadsUps({ api, tz: TZ, state: { firstSight: (k) => !seen.has(k) && (seen.add(k), true), get: (k) => kv.get(k), set: (k, v) => (v === undefined ? kv.delete(k) : kv.set(k, v)) } });
  return { h, events, lists: () => lists };
}

describe("meeting heads-ups", () => {
  it("sends one heads-up ten minutes out with the Meet link, and none on a repeat tick", async () => {
    const r = rig([ev("Lena sync", "2026-11-30T10:00:00Z")]);
    const now = at("2026-11-30T09:51:00Z");
    await r.h.sync(now);
    expect(r.h.due(now)).toEqual(["Lena sync in 10 min (3:30pm to 4:00pm IST)\nhttps://meet.google.com/aaa-bbbb-ccc"]);
    expect(r.h.due(at("2026-11-30T09:52:00Z"))).toEqual([]);
    expect(r.h.due(at("2026-11-30T09:45:00Z"))).toEqual([]);
  });

  it("gives a moved event a new heads-up time", async () => {
    const r = rig([ev("Review", "2026-11-30T10:00:00Z")]);
    await r.h.sync(at("2026-11-30T08:00:00Z"));
    expect(r.h.nextDue(at("2026-11-30T08:00:00Z"))?.toISOString()).toBe(new Date(Date.parse("2026-11-30T10:00:00Z") - LEAD_MS).toISOString());
    r.events[0] = ev("Review", "2026-11-30T12:00:00Z");
    await r.h.sync(at("2026-11-30T08:01:00Z"), true);
    expect(r.h.due(at("2026-11-30T09:55:00Z"))).toEqual([]);
    expect(r.h.due(at("2026-11-30T11:55:00Z"))).toHaveLength(1);
  });

  it("skips events with no link or place, declined ones, and stops at the daily cap", async () => {
    const many = [...Array(15)].map((_, i) => ev(`m${i}`, "2026-11-30T10:00:00Z"));
    const r = rig([ev("solo", "2026-11-30T10:00:00Z", { meetUrl: undefined }), ev("no", "2026-11-30T10:00:00Z", { myResponse: "declined" }), ...many]);
    await r.h.sync(at("2026-11-30T09:55:00Z"));
    const sent = r.h.due(at("2026-11-30T09:55:00Z"));
    expect(sent).toHaveLength(MAX_PER_DAY);
    expect(sent.some((t) => t.startsWith("solo") || t.startsWith("no "))).toBe(false);
  });

  it("re-reads the calendar only when its copy is old, unless told it changed", async () => {
    const r = rig([]);
    await r.h.sync(at("2026-11-30T08:00:00Z"));
    await r.h.sync(at("2026-11-30T08:10:00Z"));
    expect(r.lists()).toBe(1);
    await r.h.sync(at("2026-11-30T08:11:00Z"), true);
    expect(r.lists()).toBe(2);
  });

  it("names the place when there is no Meet link", () => {
    expect(headsUpText(ev("Dentist", "2026-11-30T09:00:00Z", { meetUrl: undefined, location: "Indiranagar" }), TZ)).toBe("Dentist in 10 min (2:30pm to 3:00pm IST)\nIndiranagar");
  });
});

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHECK_EVERY_MS, WatchStore, afterSend, checkWatches, replyIn, sendOf, type ThreadApi, type ThreadMessage, type ThreadWatch } from "../src/threads.js";

const ME = "kartik@gmail.com";
const t0 = new Date("2026-11-29T10:00:00Z");
const hours = (h: number) => new Date(t0.getTime() + h * 3_600_000);
const msg = (sender: string, at: Date, labels: string[] = ["INBOX"]): ThreadMessage => ({ id: `m${at.getTime()}`, sender, at: at.toISOString(), labels, subject: "Friday review", preview: "sounds good", to: ME });

function store() {
  return new WatchStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "peril-threads-")), "peril.db"));
}

class FakeThreads implements ThreadApi {
  readonly thread: ThreadMessage[] = [msg(`Kartik <${ME}>`, t0, ["SENT"])];
  fetches = 0;
  async messages() {
    this.fetches++;
    return this.thread;
  }
}

describe("thread watches", () => {
  it("counts only a message from someone else after the watch began as a reply", () => {
    const w = { since: t0.toISOString() } as ThreadWatch;
    expect(replyIn(w, [msg(`Kartik <${ME}>`, hours(1), ["SENT"]), msg(ME, hours(2))], ME)).toBeUndefined();
    expect(replyIn(w, [msg("Lena <lena@acme.com>", hours(-1))], ME)).toBeUndefined();
    expect(replyIn(w, [msg("Lena <lena@acme.com>", hours(3))], ME)?.sender).toBe("Lena <lena@acme.com>");
  });

  it("refuses a move the state table does not allow", () => {
    const s = store();
    afterSend(s, { threadId: "t1", subject: "x", to: ["lena@acme.com"], now: t0 });
    s.move("t1", "replied");
    expect(() => s.move("t1", "watching")).toThrow("cannot become watching");
  });

  it("offers a nudge when the due day passes, counts the nudge, and gives up after two", async () => {
    const s = store();
    const api = new FakeThreads();
    afterSend(s, { threadId: "t1", subject: "Friday review", to: ["lena@acme.com"], now: t0, days: 1 });
    expect(await checkWatches({ store: s, api, owner: ME, now: hours(2) })).toEqual([]);
    for (const nudge of [1, 2]) {
      const due = await checkWatches({ store: s, api, owner: ME, now: hours(30 * nudge) });
      expect(due.map((o) => o.kind)).toEqual(["due"]);
      afterSend(s, { threadId: "t1", subject: "Friday review", to: ["lena@acme.com"], now: hours(30 * nudge), days: 1 });
      expect(s.get("t1")?.nudges).toBe(nudge);
    }
    expect((await checkWatches({ store: s, api, owner: ME, now: hours(100) })).map((o) => o.kind)).toEqual(["gave_up"]);
    expect(s.open()).toEqual([]);
  });

  it("reports a reply once, even when the webhook already marked it", async () => {
    const s = store();
    const api = new FakeThreads();
    afterSend(s, { threadId: "t1", subject: "Friday review", to: ["lena@acme.com"], now: t0 });
    api.thread.push(msg("Lena <lena@acme.com>", hours(1)));
    const first = await checkWatches({ store: s, api, owner: ME, now: new Date(t0.getTime() + CHECK_EVERY_MS) });
    expect(first.map((o) => o.kind)).toEqual(["replied"]);
    expect(await checkWatches({ store: s, api, owner: ME, now: hours(48) })).toEqual([]);
  });

  it("polls a quiet watch at most every six hours and wakes for the earliest due time", async () => {
    const s = store();
    const api = new FakeThreads();
    afterSend(s, { threadId: "t1", subject: "a", to: [], now: t0, days: 3 });
    afterSend(s, { threadId: "t2", subject: "b", to: [], now: t0, days: 3 });
    expect(s.nextDue()?.toISOString()).toBe(new Date(t0.getTime() + CHECK_EVERY_MS).toISOString());
    await checkWatches({ store: s, api, owner: ME, now: hours(1) });
    expect(api.fetches).toBe(0);
    await checkWatches({ store: s, api, owner: ME, now: hours(6) });
    expect(api.fetches).toBe(2);
  });

  it("reads the thread id and recipients of a send from the call and its result", () => {
    const args = { slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "Lena@Acme.com", subject: "Friday review", body: "?" } };
    expect(sendOf("apps_execute", args, JSON.stringify({ id: "m1", threadId: "t9" }))).toEqual({ threadId: "t9", subject: "Friday review", to: ["lena@acme.com"] });
    expect(sendOf("apps_execute", { slug: "GMAIL_FETCH_EMAILS", arguments: {} }, "{}")).toBeUndefined();
  });
});

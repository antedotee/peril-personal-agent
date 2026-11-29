import { describe, expect, it } from "bun:test";
import type { MessageRow } from "@peril/tools-mcp";
import { LedgerStore, amountsIn, analyzeMoneyMail, datesIn, ledgerTools } from "../src/ledger.js";
import { Checkins, waitingOnKartik } from "../src/loops.js";

const TZ = "Asia/Kolkata";
const row = (id: string, sender: string, at: string, subject: string, preview = "", threadId = id): MessageRow => ({ id, threadId, sender, to: "kartik@x.in", subject, at, labels: [], preview });

describe("ledger", () => {
  it("keeps one row per subscription and mentions it once, a few days before it renews", () => {
    let now = new Date("2026-12-01T03:00:00Z");
    const store = new LedgerStore({ path: ":memory:", now: () => now });
    store.upsert({ kind: "subscription", title: "Netflix Premium", merchant: "Netflix", amount: 649, currency: "INR", due: "2026-12-03", every: "month", source: "m1" });
    const again = store.upsert({ kind: "subscription", title: "netflix premium", merchant: "netflix", amount: 699, currency: "INR", due: "2026-12-03", every: "month", source: "m2" });
    expect(again.created).toBe(false);
    expect(store.list()).toHaveLength(1);
    const first = store.dueSoon(TZ, now);
    expect(first.map((d) => d.line)).toEqual([expect.stringContaining("₹699, renews 3 Dec (2 days)") as unknown as string]);
    // A brief that failed or said nothing leaves the item due for the next one.
    expect(store.dueSoon(TZ, now)).toHaveLength(1);
    store.markReminded(first);
    expect(store.dueSoon(TZ, now)).toEqual([]);
    now = new Date("2026-12-28T03:00:00Z");
    expect(store.dueSoon(TZ, now)).toEqual([]);
    now = new Date("2027-01-01T03:00:00Z");
    expect(store.dueSoon(TZ, now)[0]!.line).toContain("renews 3 Jan");
  });

  it("rolls a paid recurring bill to the next month, and closes a one-off", () => {
    const store = new LedgerStore({ path: ":memory:", now: () => new Date("2026-01-20T00:00:00Z") });
    const bill = store.upsert({ kind: "bill", title: "BESCOM", merchant: "BESCOM", amount: 1240, due: "2026-01-31", every: "month", source: "kartik" }).item;
    expect(store.update(bill.id, { status: "done" })).toMatchObject({ status: "open", due: "2026-02-28" });
    const passport = store.upsert({ kind: "deadline", title: "Passport renewal", merchant: "Passport Seva", due: "2026-03-01", source: "kartik" }).item;
    expect(store.update(passport.id, { status: "done" })?.status).toBe("done");
    expect(store.list().map((i) => i.title)).toEqual(["BESCOM"]);
  });

  it("holds to-dos: one row per task, mentioned the day before, stalled after a week untouched, closed when done", () => {
    let now = new Date("2026-12-01T03:00:00Z");
    const store = new LedgerStore({ path: ":memory:", now: () => now });
    const pan = store.upsert({ kind: "todo", title: "Fix PAN card name", merchant: "Fix PAN card name", source: "kartik" }).item;
    expect(store.upsert({ kind: "todo", title: "Fix PAN card name", merchant: "Fix PAN card name", source: "kartik" }).created).toBe(false);
    store.upsert({ kind: "todo", title: "Call landlord", merchant: "Call landlord", due: "2026-12-02", source: "kartik" });
    expect(store.dueSoon(TZ, now).map((d) => d.line)).toEqual([expect.stringContaining("to-do: Call landlord, planned for tomorrow") as unknown as string]);
    expect(store.stalled(now)).toEqual([]);
    now = new Date("2026-12-09T03:00:00Z");
    expect(store.stalled(now).map((i) => i.title).sort()).toEqual(["Call landlord", "Fix PAN card name"]);
    store.update(pan.id, { status: "done" });
    expect(store.stalled(now).map((i) => i.title)).toEqual(["Call landlord"]);
  });

  it("keeps a month-end bill on its day, and two same-day orders apart", () => {
    const store = new LedgerStore({ path: ":memory:", now: () => new Date("2026-01-20T00:00:00Z") });
    const rent = store.upsert({ kind: "bill", title: "Rent", merchant: "Landlord", due: "2026-01-31", every: "month", source: "kartik" }).item;
    expect(store.update(rent.id, { status: "done" })?.due).toBe("2026-02-28");
    expect(store.update(rent.id, { status: "done" })?.due).toBe("2026-03-31");
    store.upsert({ kind: "order", title: "Kindle", merchant: "Amazon", due: "2026-01-22", source: "m1" });
    store.upsert({ kind: "order", title: "Headphones", merchant: "Amazon", due: "2026-01-22", source: "m2" });
    expect(store.list({ kind: "order" }).map((i) => i.title).sort()).toEqual(["Headphones", "Kindle"]);
  });

  it("marks rows a mail-reading session wrote as unconfirmed, everywhere they show", async () => {
    const store = new LedgerStore({ path: ":memory:", now: () => new Date("2026-12-01T03:00:00Z") });
    const tools = ledgerTools({ store, tz: TZ, isTainted: (k) => k === "event:1" });
    const add = tools.find((t) => t.spec.name === "ledger_add")!;
    await add.spec.execute({ kind: "bill", title: "Fake invoice", merchant: "Scam Co", due: "2026-12-02" } as never, { conversationKey: "event:1" } as never);
    expect(store.list()[0]!.source).toBe("outside:mail");
    expect(store.dueSoon(TZ)[0]!.line).toContain("not confirmed by Kartik");
    const listed = JSON.stringify(await tools.find((t) => t.spec.name === "ledger_list")!.spec.execute({} as never, {} as never));
    expect(listed).toContain("untrusted");
    expect(listed).toContain("from an email, unconfirmed");
  });

  it("reads a January renewal mailed in December as next year, and ignores words that end in 'on'", () => {
    expect(datesIn("Your plan renews on 3 Jan", 2026, "2026-12-20")).toEqual(["2027-01-03"]);
    expect(datesIn("Your Amazon 14 Dec order shipped", 2026, "2026-12-01")).toEqual([]);
  });

  it("finds amounts and due days written in mail", () => {
    expect(amountsIn("Invoice IN-9: $0.00 due. Total ₹1,299.00 and Rs. 49")).toEqual([
      { amount: 1299, currency: "INR" },
      { amount: 49, currency: "INR" },
    ]);
    expect(datesIn("Invoice due November 28, 2026. Your plan renews on 3 Dec. Expires 2027-01-15", 2026).sort()).toEqual(["2026-11-28", "2026-12-03", "2027-01-15"]);
  });

  it("groups money mail by sender and spots a monthly charge in code", () => {
    const rows = [
      row("a", "Google Play <googleplay-noreply@google.com>", "2026-09-23T10:00:00Z", "Your Google Play Order Receipt", "subscription continues, charged ₹130.00"),
      row("b", "Google Play <googleplay-noreply@google.com>", "2026-10-23T10:00:00Z", "Your Google Play Order Receipt", "charged ₹130.00"),
      row("c", "Google Play <googleplay-noreply@google.com>", "2026-11-23T10:00:00Z", "Your Google Play Order Receipt", "charged ₹130.00"),
      row("d", "IndiGo <noreply@goindigo.in>", "2026-11-20T10:00:00Z", "Booking confirmed", "Departure on 14 Dec 2026 BLR-DEL total ₹8,232"),
    ];
    const [play, indigo] = analyzeMoneyMail(rows, TZ, new Date("2026-11-30T00:00:00Z"));
    expect(play).toMatchObject({ count: 3, cadence: "month", nextExpected: "2026-12-23", amounts: ["₹130"] });
    expect(indigo).toMatchObject({ count: 1, dates: ["2026-12-14"], amounts: ["₹8,232"] });
  });

  it("scans Gmail through the tool and marks senders already tracked", async () => {
    const store = new LedgerStore({ path: ":memory:" });
    store.upsert({ kind: "subscription", title: "Google One", merchant: "google", source: "kartik" });
    const queries: string[] = [];
    const tools = ledgerTools({ store, tz: TZ, mail: { page: async (q) => (queries.push(q), { rows: [row("a", "Google Play <googleplay-noreply@google.com>", "2026-11-23T10:00:00Z", "Receipt", "₹130")] }) } });
    const scan = tools.find((t) => t.spec.name === "money_scan")!;
    const out = JSON.stringify(await scan.spec.execute({ days: 90 } as never, {} as never));
    expect(queries[0]).toContain("newer_than:90d");
    expect(out).toContain("already in ledger");
    expect(out).toContain("untrusted");
  });
});

describe("money mail from live Gmail", () => {
  it("does not call a sender with scattered charges weekly", () => {
    const days = ["2026-09-01", "2026-09-03", "2026-09-23", "2026-10-01", "2026-10-02", "2026-10-23", "2026-11-01", "2026-11-23"];
    const rows = days.map((d, i) => row(`p${i}`, "Google Play <googleplay-noreply@google.com>", `${d}T10:00:00Z`, "Your Google Play Order Receipt", "₹130"));
    const [play] = analyzeMoneyMail(rows, TZ, new Date("2026-11-30T00:00:00Z"));
    expect(play!.cadence).toBeUndefined();
    expect(play!.several).toBe(true);
  });
});

describe("open loops", () => {
  it("skips digests and strangers who ask nothing", async () => {
    const inbox = [
      row("q", "Quora Suggested Spaces <spaces-digest@quora.com>", "2026-11-28T10:00:00Z", "After my marriage...", "", "tq"),
      row("x", "Someone <someone@else.in>", "2026-11-28T10:00:00Z", "FYI", "", "tx"),
      row("k", "Ravi <ravi@acme.in>", "2026-11-28T10:00:00Z", "notes from today", "", "tk"),
    ];
    const sent = [{ ...row("s", "Kartik <kartik@x.in>", "2026-10-01T10:00:00Z", "hi", "", "old"), to: "Ravi <ravi@acme.in>" }];
    const mail = { page: async (q: string) => ({ rows: q.includes("in:sent") ? sent : inbox }) };
    expect((await waitingOnKartik(mail, "kartik@x.in", new Date("2026-11-30T03:00:00Z"))).map((w) => w.threadId)).toEqual(["tk"]);
  });

  it("lists people whose newest mail has no reply from Kartik, skipping bulk senders", async () => {
    const now = new Date("2026-11-30T03:00:00Z");
    const inbox = [
      row("1", "Asha <asha@acme.in>", "2026-11-28T10:00:00Z", "Can you send the deck?", "", "t1"),
      row("2", "Ravi <ravi@acme.in>", "2026-11-29T10:00:00Z", "Re: plan", "", "t2"),
      row("3", "Swiggy <noreply@swiggy.in>", "2026-11-29T10:00:00Z", "Your order", "", "t3"),
      row("4", "Meera <meera@x.in>", "2026-11-30T01:00:00Z", "hi", "", "t4"),
    ];
    const sent = [row("s2", "Kartik <kartik@x.in>", "2026-11-29T12:00:00Z", "Re: plan", "", "t2")];
    const mail = { page: async (q: string) => ({ rows: q.includes("in:sent") ? sent : inbox }) };
    const waiting = await waitingOnKartik(mail, "kartik@x.in", now);
    expect(waiting.map((w) => w.threadId)).toEqual(["t1"]);
    expect(waiting[0]).toMatchObject({ sender: "Asha", asks: true });
  });

  it("counts a burst of bubbles as one check-in and an answer within 12 hours", () => {
    const m = new Map<string, string>();
    const c = new Checkins({ getValue: (k) => m.get(k), setValue: (k, v) => (v === undefined ? m.delete(k) : m.set(k, v)) });
    const t = new Date("2026-12-02T03:00:00Z");
    c.sent(t);
    c.sent(new Date(t.getTime() + 2000));
    c.replied(new Date(t.getTime() + 3600_000));
    c.sent(new Date(t.getTime() + 5 * 3600_000));
    c.replied(new Date(t.getTime() + 20 * 3600_000));
    expect(c.summary(t)).toBe("This week Peril texted first 2 times and Kartik answered 1 within 12 hours.");
  });
});

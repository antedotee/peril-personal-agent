import { describe, expect, it } from "bun:test";
import { scheduleText, watchText } from "../src/classify.js";

describe("approval texts the owner reads", () => {
  it("words a watcher as the page, the condition and how often, with no raw JSON", () => {
    const text = watchText({
      description: "BLR to Goa fares on 20 Dec",
      spec: { url: "https://www.google.com/travel/flights?q=Flights%20to%20GOI&curr=INR", via: "firecrawl", extract: { kind: "regex", pattern: "₹\\s*([\\d,]+)" }, condition: { op: "lt", value: 3500 } },
      everyMinutes: 180,
    });
    expect(text).toBe('watch "BLR to Goa fares on 20 Dec" on www.google.com and text you when it drops below 3500, every 3 hours');
  });

  it("words a change watcher without a value", () => {
    expect(watchText({ description: "IANA reserved domains page", spec: { url: "https://www.iana.org/domains/reserved", extract: { kind: "text" }, condition: { op: "changed" } }, everyMinutes: 45 })).toBe(
      'watch "IANA reserved domains page" on www.iana.org and text you when it changes, every 45 min',
    );
  });

  it("words a say: job as a reminder at a readable IST time", () => {
    expect(scheduleText({ prompt: "say: Your credit card bill is due today.", at: "2026-11-30T10:00:00+05:30" })).toBe('remind you "Your credit card bill is due today." at Mon 30 Nov, 10:00am IST');
  });

  it("shows any other job's prompt in full, and keeps the cron line", () => {
    expect(scheduleText({ prompt: "send me the top AI news", cron: "0 9 * * *", tz: "Asia/Kolkata" })).toBe('run "send me the top AI news" on the repeating schedule 0 9 * * * (Asia/Kolkata)');
  });
});

describe("email approvals", () => {
  it("show the whole body the owner is approving, with its line breaks", async () => {
    const { describeAppCall } = await import("../src/apps.js");
    const body = "Hi, I'm Peril, Kartik's assistant. Kartik would like a 30 minute call with you next week. These times work for him (IST):\n1. Mon 7 Dec, 11:00am to 11:30am\n2. Tue 8 Dec, 3:00pm to 3:30pm\n3. Wed 9 Dec, 5:00pm to 5:30pm\n\n\nReply with the one that suits you.";
    const text = describeAppCall({ slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.com", subject: "30 min call next week?", body } });
    expect(text).toContain("3. Wed 9 Dec, 5:00pm to 5:30pm\n\nReply with the one that suits you.");
    expect(text).toContain("2. Tue 8 Dec");
  });
  it("caps a very long body and says how much is left out", async () => {
    const { approvalBody } = await import("../src/apps.js");
    expect(approvalBody("x".repeat(1600))).toEndWith("… (100 more characters)");
  });
});

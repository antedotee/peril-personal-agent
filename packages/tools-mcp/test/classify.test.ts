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

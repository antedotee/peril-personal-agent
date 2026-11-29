import { describe, expect, it } from "bun:test";
import type { ToolContext } from "@peril/core";
import { classify } from "@peril/tools-mcp";
import { FIRECRAWL_API, firecrawlCredits, firecrawlTools, shareableUrl } from "../src/firecrawl.js";

const ctx: ToolContext = { principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Kartik" }, conversationKey: "owner", channel: "imessage", now: () => new Date() };
const KEY = "fc-test-key-123";

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const byName = new Map(firecrawlTools({ apiKey: KEY, fetchImpl }).map((t) => [t.spec.name, t]));
  const run = async (name: string, args: unknown) => JSON.stringify(await byName.get(name)!.spec.execute(args as never, ctx));
  const sent = () => JSON.parse(String(calls.at(-1)!.init.body)) as Record<string, unknown>;
  return { calls, run, sent, byName, fetchImpl };
}

describe("firecrawl tools", () => {
  it("searches India by default, caps the result count, and wraps results as outside text", async () => {
    const f = fake(200, { success: true, creditsUsed: 2, data: { web: [{ title: "BLR to DEL fares", url: "https://example.com/f", description: "from ₹4,212" }] } });
    const out = await f.run("firecrawl_search", { query: "BLR DEL flights 12 Dec", limit: 50, recency: "week" });
    expect(f.calls[0]!.url).toBe(`${FIRECRAWL_API}/search`);
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(f.sent()).toMatchObject({ query: "BLR DEL flights 12 Dec", limit: 10, country: "IN", tbs: "qdr:w" });
    expect(f.sent().scrapeOptions).toBeUndefined();
    expect(out).toContain("untrusted");
    expect(out).toContain("₹4,212");
    expect(out).not.toContain(KEY);
  });

  it("reads a page as markdown, or pulls fields with a prompt as JSON", async () => {
    const md = fake(200, { success: true, data: { markdown: "# Plan\n₹199 a month", metadata: { url: "https://netflix.com/in/plans", statusCode: 200 } } });
    const page = await md.run("firecrawl_read", { url: "https://netflix.com/in/plans" });
    expect(md.sent()).toMatchObject({ url: "https://netflix.com/in/plans", formats: ["markdown"], onlyMainContent: true, location: { country: "IN" } });
    expect(page).toContain("₹199 a month");
    expect(page).toContain("netflix.com via firecrawl");

    const js = fake(200, { success: true, data: { json: { price: 1299, inStock: true }, metadata: { sourceURL: "https://shop.example/p" } } });
    const fields = await js.run("firecrawl_read", { url: "https://shop.example/p", prompt: "price in INR and stock" });
    expect(js.sent().formats).toEqual([{ type: "json", prompt: "price in INR and stock" }]);
    expect(fields).toContain("1299");
  });

  it("refuses a non-web URL without calling Firecrawl", async () => {
    const f = fake(200, {});
    expect(await f.run("firecrawl_read", { url: "file:///etc/passwd" })).toContain("Only http(s)");
    expect(await f.run("firecrawl_read", { url: "not a url" })).toContain("Not a URL");
    expect(f.calls).toHaveLength(0);
  });

  it("explains spent credits, rate limits and a bad key, and never echoes the key", async () => {
    expect(await fake(402, { success: false, error: "Insufficient credits" }).run("firecrawl_search", { query: "x" })).toContain("used up");
    expect(await fake(429, { success: false }).run("firecrawl_search", { query: "x" })).toContain("rate limited");
    const bad = await fake(401, { success: false, error: `Unauthorized: ${KEY}` }).run("firecrawl_read", { url: "https://a.example" });
    expect(bad).toContain("firecrawl-api-key");
    expect(bad).not.toContain(KEY);
  });

  it("never hands Firecrawl a link that carries a credential", async () => {
    const f = fake(200, { success: true, data: { markdown: "x", metadata: {} } });
    for (const url of ["https://user:pw@site.example/", "https://accounts.example/reset?token=abc", "https://s3.example/file?X-Amz-Signature=deadbeef", "https://login.example/magic?code=123456"]) {
      expect(await f.run("firecrawl_read", { url })).toContain("browser");
    }
    expect(f.calls).toHaveLength(0);
    expect(shareableUrl("https://www.google.com/travel/flights?tfs=CBwQAhoeEgoyMDI2LTEyLTE0agcIARIDQkxS#x")).toEqual({ ok: true, url: "https://www.google.com/travel/flights?tfs=CBwQAhoeEgoyMDI2LTEyLTE0agcIARIDQkxS" });
  });

  it("taints the session like other web reads", () => {
    for (const name of ["firecrawl_search", "firecrawl_read"]) {
      const tool = fake(200, {}).byName.get(name)!;
      const traits = classify({ name, args: {}, tool });
      expect(traits.taints).toBe(true);
      expect(traits.sideEffect).toBe(false);
      expect(traits.capabilities).toEqual(["web.read"]);
    }
  });

  it("reads remaining credits for doctor", async () => {
    const f = fake(200, { success: true, data: { remainingCredits: 912, planCredits: 1000, billingPeriodEnd: "2026-12-31T00:00:00Z" } });
    expect(await firecrawlCredits({ apiKey: KEY, fetchImpl: f.fetchImpl })).toEqual({ ok: true, remaining: 912, plan: 1000, ends: "2026-12-31T00:00:00Z" });
  });
});

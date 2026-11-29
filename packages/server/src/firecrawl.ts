/**
 * Firecrawl for travel, shopping, bills and subscription pages: search the web and read a
 * page as clean markdown or as fields pulled out by a prompt, from Firecrawl's servers
 * instead of the Sprite's Chrome. The free plan is 1,000 credits a month with no card, so
 * running out stops the tools and never bills. Results are outside text and taint the session.
 */
import { Type } from "typebox";
import { defineTool, textResult, wrapUntrusted, type RegisteredTool } from "@peril/core";

export const FIRECRAWL_API = "https://api.firecrawl.dev/v2";
const TIMEOUT_MS = 60_000;
const TEXT_CAP = 20_000;
const SNIPPET_CAP = 1_500;
const DEFAULT_RESULTS = 5;
const MAX_RESULTS = 10;
const RECENCY: Readonly<Record<string, string>> = { hour: "qdr:h", day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

export interface FirecrawlDeps {
  apiKey: string;
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}\n[cut at ${cap} characters]` : text;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** One POST to Firecrawl. A failure comes back as a line Kiro can act on, never the key. */
async function call(deps: FirecrawlDeps, path: string, body: Json, signal?: AbortSignal): Promise<{ ok: true; data: Json } | { ok: false; reason: string }> {
  const doFetch = deps.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${FIRECRAWL_API}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${deps.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: `Firecrawl did not answer (${err instanceof Error ? err.message : String(err)}). Use web_search or the browser instead.` };
  }
  const data = (await res.json().catch(() => ({}))) as Json;
  if (res.ok && data.success !== false) return { ok: true, data };
  const why = str(data.error) || `HTTP ${res.status}`;
  if (res.status === 402) return { ok: false, reason: "Firecrawl's free credits for this month are used up. Use web_search, web_fetch or the browser instead, and tell Kartik once." };
  if (res.status === 429) return { ok: false, reason: "Firecrawl is rate limited (the free plan allows 10 requests a minute). Wait a minute or use web_search." };
  if (res.status === 401) return { ok: false, reason: "Firecrawl refused the API key. Tell Kartik the key in ~/.peril/secrets/firecrawl-api-key needs replacing." };
  return { ok: false, reason: `Firecrawl failed: ${clip(why.split(deps.apiKey).join("[key]"), 300)}` };
}

const SECRET_QUERY = /^(token|access_?token|id_?token|auth|authuser_?token|key|api_?key|sig|signature|x-amz-signature|code|otp|password|pass|session|sessionid|sid|secret|reset|reset_?token|magic|login|ticket|jwt)$/i;

/**
 * A URL safe to hand to a third party: http(s), no userinfo, no query value that looks like a
 * credential (reset links, signed downloads, magic logins), and no fragment.
 */
export function shareableUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: `Not a URL: ${raw}` };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: `Only http(s) pages: ${raw}` };
  if (u.username || u.password) return { ok: false, reason: "That link carries a login; open it in the browser instead." };
  for (const [k, v] of u.searchParams) {
    // Long opaque values are normal in fare and shop search URLs, so only the parameter name decides.
    if (SECRET_QUERY.test(k) && v) {
      return { ok: false, reason: "That link looks like it carries a token (a sign-in, reset or download link). Firecrawl is a third party, so open it in the browser instead." };
    }
  }
  u.hash = "";
  return { ok: true, url: u.toString() };
}

function fail(reason: string) {
  return { content: [{ type: "text" as const, text: reason }], isError: true };
}

export function firecrawlTools(deps: FirecrawlDeps): RegisteredTool[] {
  const search = defineTool({
    name: "firecrawl_search",
    label: "Search with Firecrawl",
    description:
      "Search the web through Firecrawl for flights, hotels, products, prices, plans and subscription terms. Returns titles, links and snippets; set read to true to also get each result page as markdown (1 more credit per page). Costs 2 credits per 10 results from a 1,000-credit monthly budget, so prefer it over web_search when you need fresh prices or clean page text, and keep limit small.",
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Number({ description: `Results, default ${DEFAULT_RESULTS}, at most ${MAX_RESULTS}` })),
      country: Type.Optional(Type.String({ description: "ISO country code for local results, default IN" })),
      recency: Type.Optional(Type.String({ description: "Only results from the last: hour, day, week, month or year" })),
      read: Type.Optional(Type.Boolean({ description: "Also return each result page as markdown" })),
    }),
    meta: { capabilities: ["web.read"], group: "web", describe: (a) => `firecrawl search ${str((a as Json).query)}` },
    execute: async ({ query, limit, country, recency, read }, _ctx, signal) => {
      const n = Math.max(1, Math.min(MAX_RESULTS, Math.round(limit ?? DEFAULT_RESULTS)));
      const tbs = recency ? RECENCY[recency.toLowerCase()] : undefined;
      const body: Json = { query, limit: n, country: (country ?? "IN").toUpperCase(), ignoreInvalidURLs: true };
      if (tbs) body.tbs = tbs;
      if (read) body.scrapeOptions = { formats: ["markdown"], onlyMainContent: true, blockAds: true };
      const out = await call(deps, "/search", body, signal);
      if (!out.ok) return fail(out.reason);
      const web = ((out.data.data as Json | undefined)?.web ?? []) as Json[];
      if (web.length === 0) return textResult(`No results for "${query}".`);
      const lines = web.map((r, i) => {
        const head = `${i + 1}. ${str(r.title) || str(r.url)}\n   ${str(r.url)}${str(r.description) ? `\n   ${str(r.description)}` : ""}`;
        return read && str(r.markdown) ? `${head}\n${clip(str(r.markdown), SNIPPET_CAP * 2)}` : head;
      });
      const used = typeof out.data.creditsUsed === "number" ? `\n(${out.data.creditsUsed} Firecrawl credits used)` : "";
      return textResult(wrapUntrusted(clip(lines.join("\n"), TEXT_CAP), `firecrawl search for ${query}`) + used);
    },
  });

  const scrape = defineTool({
    name: "firecrawl_read",
    label: "Read a page with Firecrawl",
    description:
      "Read one public page through Firecrawl, rendered with JavaScript, as clean markdown (1 credit). Give prompt to get back only the fields you name as JSON instead, such as fares and times, a price and stock, or a plan's price and renewal terms (5 credits). Use it for pages web_fetch cannot read. It cannot log in: for a page behind Kartik's login, use the browser. Never pass a link from an email that carries a token or a sign-in code.",
    parameters: Type.Object({
      url: Type.String(),
      prompt: Type.Optional(Type.String({ description: "What to pull out, e.g. 'each flight: airline, departure, arrival, stops, total price in INR'" })),
      schema: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Optional JSON Schema for the fields; use with prompt" })),
      mobile: Type.Optional(Type.Boolean({ description: "Load the mobile version of the site" })),
      country: Type.Optional(Type.String({ description: "ISO country to load the page from, for local prices; default IN" })),
    }),
    meta: { capabilities: ["web.read"], group: "web", describe: (a) => `firecrawl read ${str((a as Json).url)}` },
    execute: async ({ url, prompt, schema, mobile, country }, _ctx, signal) => {
      const safe = shareableUrl(url);
      if (!safe.ok) return fail(safe.reason);
      const target = new URL(safe.url);
      const extract = prompt || schema;
      const format: Json = { type: "json", ...(prompt ? { prompt } : {}), ...(schema ? { schema } : {}) };
      const body: Json = { url: target.toString(), formats: extract ? [format] : ["markdown"], onlyMainContent: true, blockAds: true, removeBase64Images: true, location: { country: (country ?? "IN").toUpperCase() } };
      if (mobile) body.mobile = true;
      const out = await call(deps, "/scrape", body, signal);
      if (!out.ok) return fail(out.reason);
      const data = (out.data.data ?? {}) as Json;
      const meta = (data.metadata ?? {}) as Json;
      const finalUrl = str(meta.url) || str(meta.sourceURL) || target.toString();
      const status = typeof meta.statusCode === "number" ? `HTTP ${meta.statusCode} ` : "";
      const text = extract ? JSON.stringify(data.json ?? null, null, 1) : str(data.markdown);
      return textResult(`${status}${finalUrl}\n` + wrapUntrusted(clip(text.trim() || "(empty page)", TEXT_CAP), `web page ${new URL(finalUrl).host} via firecrawl`));
    },
  });

  return [search, scrape];
}

/** A watcher fetcher: the page as markdown from India, for pages a plain fetch cannot read. */
export function firecrawlFetcher(deps: FirecrawlDeps): (url: string) => Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  return async (raw) => {
    const safe = shareableUrl(raw);
    if (!safe.ok) return safe;
    const url = safe.url;
    const out = await call(deps, "/scrape", { url, formats: ["markdown"], onlyMainContent: true, blockAds: true, removeBase64Images: true, location: { country: "IN" } });
    if (!out.ok) return out;
    const markdown = str(((out.data.data ?? {}) as Json).markdown);
    return markdown ? { ok: true, text: markdown } : { ok: false, reason: "Firecrawl returned an empty page" };
  };
}

/** For doctor: whether the key works and how many credits are left. Costs nothing. */
export async function firecrawlCredits(deps: FirecrawlDeps): Promise<{ ok: true; remaining: number; plan: number; ends: string } | { ok: false; reason: string }> {
  const doFetch = deps.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${FIRECRAWL_API}/team/credit-usage`, { headers: { authorization: `Bearer ${deps.apiKey}` }, signal: AbortSignal.timeout(15_000) });
    const body = (await res.json().catch(() => ({}))) as Json;
    const data = (body.data ?? {}) as Json;
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}${str(body.error) ? `: ${clip(str(body.error), 120)}` : ""}` };
    return { ok: true, remaining: Number(data.remainingCredits ?? 0), plan: Number(data.planCredits ?? 0), ends: str(data.billingPeriodEnd) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

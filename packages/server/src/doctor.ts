/**
 * `bun run doctor`: one line per integration, with the next step when something is missing.
 * Runs inside the Sprite. Prints no secret values.
 */
import { GOOGLE_RULES, GOOGLE_TOOLKITS } from "@peril/tools-mcp";
import { loadEnv } from "./env.js";
import { firecrawlCredits } from "./firecrawl.js";
import path from "node:path";
import { PerilStore } from "./store.js";
import { ComposioMeter } from "./usage.js";

type Check = { name: string; run: () => Promise<{ ok: boolean; detail: string }> };

async function sh(cmd: string[]): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    return { code: await proc.exited, out: out.trim() };
  } catch (error) {
    return { code: 127, out: error instanceof Error ? error.message : String(error) };
  }
}

async function getJson(url: string): Promise<{ ok: true; body: unknown } | { ok: false; detail: string }> {
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, detail: `${res.status} ${(await res.text()).slice(0, 160)}` };
    return { ok: true, body: await res.json() };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function itemsOf(body: unknown): Array<Record<string, unknown>> {
  const items = typeof body === "object" && body !== null ? (body as { items?: unknown }).items : undefined;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

const env = loadEnv();

const checks: Check[] = [
  { name: "bun", run: async () => ({ ok: true, detail: Bun.version }) },
  {
    name: "kiro-cli",
    run: async () => {
      const r = await sh([env.kiroBin, "whoami"]);
      return r.code === 0 ? { ok: true, detail: r.out.split("\n")[0] ?? "signed in" } : { ok: false, detail: "run: kiro-cli login --use-device-flow (choose Your organization)" };
    },
  },
  {
    name: "agent-browser",
    run: async () => {
      const r = await sh(["agent-browser", "--version"]);
      return r.code === 0 ? { ok: true, detail: r.out } : { ok: false, detail: "run: npm i -g agent-browser && agent-browser install --with-deps" };
    },
  },
  { name: "owner phone", run: async () => (env.owner.phone ? { ok: true, detail: "set" } : { ok: false, detail: "set PERIL_OWNER_PHONE in peril.env" }) },
  { name: "public url", run: async () => {
      if (!env.publicUrl) return { ok: false, detail: "set PERIL_PUBLIC_URL from `sprite url -s peril`" };
      try {
        const res = await fetch(`${env.publicUrl}/health`);
        return { ok: res.ok, detail: `${env.publicUrl}/health -> ${res.status}` };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    } },
  { name: "photon", run: async () => (env.photon ? { ok: true, detail: `project ${env.photon.projectId}` } : { ok: false, detail: "set PERIL_PHOTON_PROJECT_ID and write secrets/photon-project-secret, secrets/photon-webhook-secret" }) },
  {
    name: "sprites connectors",
    run: async () => {
      try {
        const res = await fetch("https://api.sprites.dev/v1/gateway/list");
        const body = await res.text();
        return { ok: res.ok, detail: res.ok ? body.slice(0, 400) : `gateway list -> ${res.status} (works only inside a Sprite)` };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
  },
  {
    name: "composio",
    run: async () => {
      if (!env.composio) return { ok: false, detail: "create the Composio connector, then set PERIL_COMPOSIO_GATEWAY" };
      const { gatewayUrl, userId, toolkits } = env.composio;
      const res = await getJson(`${gatewayUrl}/api/v3.1/connected_accounts?user_ids=${encodeURIComponent(userId)}&limit=100`);
      if (!res.ok) return { ok: false, detail: `connected accounts -> ${res.detail}` };
      const active = new Set(itemsOf(res.body).filter((i) => i.status === "ACTIVE").map((i) => String((i.toolkit as { slug?: unknown } | undefined)?.slug ?? "")));
      const missing = toolkits.filter((t) => !active.has(t.toLowerCase()));
      return missing.length ? { ok: false, detail: `no active connection for ${missing.join(", ")} (user ${userId})` } : { ok: true, detail: `active: ${toolkits.join(", ")}` };
    },
  },
  {
    name: "composio usage",
    run: async () => {
      const u = new ComposioMeter({ store: new PerilStore(path.join(env.dataDir, "peril.db")), alert: async () => undefined }).snapshot();
      return { ok: u.total < u.limit * 0.8, detail: `${u.month}: ${u.total} of ${u.limit} counted (${u.exec} tool calls, ${u.trigger} events). Composio's dashboard has the billed number` };
    },
  },
  {
    name: "google tool table",
    run: async () => {
      if (!env.composio) return { ok: false, detail: "Composio is not configured" };
      const unknown: string[] = [];
      for (const kit of env.composio.toolkits.filter((t) => GOOGLE_TOOLKITS.has(t.toLowerCase()))) {
        const res = await getJson(`${env.composio.gatewayUrl}/api/v3.1/tools?toolkit_slug=${kit.toLowerCase()}&limit=500`);
        if (!res.ok) return { ok: false, detail: `${kit} catalog -> ${res.detail}` };
        for (const item of itemsOf(res.body)) if (typeof item.slug === "string" && !GOOGLE_RULES.has(item.slug)) unknown.push(item.slug);
      }
      return unknown.length ? { ok: false, detail: `refused until they get a row in google-rules.ts: ${unknown.join(", ")}` } : { ok: true, detail: "every live Google tool has a row" };
    },
  },
  {
    name: "cron-job.org",
    run: async () => {
      if (!env.cronJob) return { ok: false, detail: "create a Custom API connector for https://api.cron-job.org, then set PERIL_CRONJOB_GATEWAY" };
      const res = await getJson(`${env.cronJob.gatewayUrl}/jobs`);
      return res.ok ? { ok: true, detail: `${((res.body as { jobs?: unknown[] }).jobs ?? []).length} job(s)` } : { ok: false, detail: `jobs -> ${res.detail}` };
    },
  },
  {
    name: "firecrawl",
    run: async () => {
      if (!env.firecrawl) return { ok: true, detail: "not set up (optional): write a Firecrawl API key to secrets/firecrawl-api-key, mode 600" };
      const r = await firecrawlCredits({ apiKey: env.firecrawl.apiKey });
      return r.ok ? { ok: true, detail: `${r.remaining} of ${r.plan} credits left${r.ends ? ` until ${r.ends.slice(0, 10)}` : ""}` } : { ok: false, detail: `credit check -> ${r.reason}` };
    },
  },
  { name: "tick key", run: async () => (env.tickKey ? { ok: true, detail: "set" } : { ok: false, detail: "rerun setup.sh to generate secrets/tick-key" }) },
  { name: "sprite tasks api", run: async () => (env.spriteSocket ? { ok: true, detail: env.spriteSocket } : { ok: false, detail: "not inside a Sprite; holds are disabled" }) },
];

let failed = 0;
for (const check of checks) {
  const result = await check.run();
  if (!result.ok) failed++;
  process.stdout.write(`${result.ok ? "ok  " : "MISS"} ${check.name.padEnd(20)} ${result.detail}\n`);
}
process.exit(failed === 0 ? 0 : 1);

/**
 * Drive the lab Peril (deploy/sprite/lab.sh) through deploy/sprite/capabilities.json, one item
 * at a time, and append what happened to <lab>/capability-results.jsonl: every text Peril sent,
 * the guarded tool calls with their outcomes, Kiro tools Peril refused, and approvals raised.
 * Items already in the results file are skipped, so a stopped run resumes where it left off.
 *   bun deploy/sprite/capability-run.ts [ids...]
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { Scheduler, StateDir } from "@peril/core";

const LAB = process.env.PERIL_LAB_DIR ?? path.join(process.env.HOME!, ".peril-lab");
const PORT = Number(process.env.PERIL_LAB_PORT ?? 18080) + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.join(LAB, "capability-results.jsonl");
const SUITE = path.join(import.meta.dir, "capabilities.json");
const DEEP_WAIT_MS = 7 * 60_000;

type Item = { id: string; cat: string; cap: string; turns?: string[]; static?: string };

const suite = JSON.parse(fs.readFileSync(SUITE, "utf8")) as Item[];
const only = new Set(process.argv.slice(2));
const done = new Set(fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id) : []);

async function hold(): Promise<void> {
  await fetch("http://sprite/v1/tasks/capability-run", { method: "PUT", unix: "/.sprite/api.sock", headers: { "content-type": "application/json" }, body: JSON.stringify({ expire: "15m" }) }).catch(() => undefined);
}

async function say(text: string): Promise<string[]> {
  const res = await fetch(`${BASE}/dev/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(330_000) });
  return ((await res.json()) as { sent?: string[] }).sent ?? [];
}

function lines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function runningDeep(since: string): boolean {
  const db = new Database(path.join(LAB, "peril.db"), { readonly: true });
  try {
    const raw = (db.query("SELECT v FROM kv WHERE k = 'deep-tasks'").get() as { v: string } | null)?.v;
    const tasks = raw ? (JSON.parse(raw) as Array<{ state: string; startedAt: string }>) : [];
    return tasks.some((t) => t.state === "running" && t.startedAt >= since);
  } finally {
    db.close();
  }
}

function approvals(): Array<{ token: string; status: string; summary: string; createdAt: string }> {
  const file = path.join(LAB, "approvals.json");
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ token: string; status: string; summary: string; createdAt: string }>) : [];
}

async function fire(name: string): Promise<void> {
  const scheduler = new Scheduler(new StateDir(LAB));
  const seed = scheduler.list().find((e) => e.name === name);
  if (!seed) throw new Error(`no ${name} job in the lab`);
  const at = new Date().toISOString();
  scheduler.create({ name, at, nextRunAt: at, prompt: seed.prompt, tz: seed.tz ?? "Asia/Kolkata", enabled: true });
  // The tick runs the whole job; the HTTP connection may close first, so wait on the job instead.
  await fetch(`${BASE}/dev/tick`, { method: "POST", signal: AbortSignal.timeout(330_000) }).catch(() => undefined);
  for (let i = 0; i < 36 && !scheduler.list().some((e) => e.name === name && e.at === at && e.lastRunAt); i++) await Bun.sleep(5000);
  await Bun.sleep(name === "briefing" ? 60_000 : 5000);
}

let sentSoFar = (await say("/fresh")).length;
for (const item of suite) {
  if (done.has(item.id) || (only.size && !only.has(item.id))) continue;
  if (item.static) {
    fs.appendFileSync(OUT, `${JSON.stringify({ id: item.id, cat: item.cat, cap: item.cap, static: item.static })}\n`);
    continue;
  }
  await hold();
  const started = new Date().toISOString();
  const auditStart = lines(path.join(LAB, "audit.jsonl")).length;
  const logStart = lines(path.join(LAB, "lab.log")).length;
  const approvalTokens = new Set(approvals().map((a) => a.token));
  sentSoFar = (await say("/fresh")).length;
  const t0 = Date.now();
  let sent: string[] = [];
  for (const turn of item.turns ?? []) {
    if (turn.startsWith("!wait:")) await Bun.sleep(Number(turn.slice(6)) * 1000);
    else if (turn.startsWith("!fire:")) await fire(turn.slice(6));
    else sent = await say(turn);
  }
  while (Date.now() - t0 < DEEP_WAIT_MS && runningDeep(started)) await Bun.sleep(10_000);
  await Bun.sleep(3000);
  sent = await say("/fresh");
  const texts = sent.slice(sentSoFar).filter((t) => t.trim());
  sentSoFar = sent.length;
  const tools = lines(path.join(LAB, "audit.jsonl"))
    .slice(auditStart)
    .map((l) => JSON.parse(l) as { kind: string; detail?: { tool?: string; outcome?: string } })
    .filter((e) => e.detail?.tool && e.detail.outcome)
    .map((e) => `${e.detail!.tool}:${e.detail!.outcome}`);
  const refused = lines(path.join(LAB, "lab.log")).slice(logStart).filter((l) => l.includes("refused Kiro tool"));
  const raised = approvals().filter((a) => !approvalTokens.has(a.token)).map((a) => a.summary.slice(0, 200));
  fs.appendFileSync(OUT, `${JSON.stringify({ id: item.id, cat: item.cat, cap: item.cap, turns: item.turns, seconds: Math.round((Date.now() - t0) / 1000), texts, tools, refused, approvals: raised })}\n`);
  process.stdout.write(`${item.id} ${Math.round((Date.now() - t0) / 1000)}s ${texts.length} texts ${tools.length} tools\n`);
}
process.stdout.write("ALL DONE\n");

/**
 * Boot Peril: one process, one SQLite file, one Kiro child. Run as a Sprite service; see
 * deploy/sprite/setup.sh.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ApprovalStore,
  AuditLog,
  MemoryStore,
  OwnerNotifier,
  PolicyEngine,
  ReceiptStore,
  Scheduler,
  StateDir,
  ToolRegistry,
  MemoryIndex,
  coreTools,
  memorySearchTool,
  defaultConfig,
  perilPolicy,
  type InstinctConfig,
  type Outbox,
} from "@peril/core";
import { Brain, FileSessionStore, spawnKiro } from "@peril/brain";
import { FakeLine, PhotonLine, type InboundEvent } from "@peril/channel";
import { CalendarStore, Guard, MailPlanStore, UnsubPlanStore, appsTools, calendarTools, composioCalendar, composioMail, gatewayTransport, mailTools, makeClassifier, unsubscribeTools, type MailApi } from "@peril/tools-mcp";
import { localApp, publicApp } from "./app.js";
import { WakePlanner, cronJobGateway } from "./clock.js";
import { Conductor } from "./conductor.js";
import { loadEnv } from "./env.js";
import { noHolds, spriteHolds } from "./holds.js";
import { perilTools } from "./peril-tools.js";
import { PerilStore } from "./store.js";
import { WatcherStore, watcherTools } from "./watchers.js";
import { composioEventsHandler } from "./events.js";
import { CodeBox, agentBrowserFill, codeTools } from "./codebox.js";
import { whisperTranscriber } from "./voice.js";
import { agentBrowserCli, browserTools } from "./browser.js";
import { firecrawlCredits, firecrawlFetcher, firecrawlTools } from "./firecrawl.js";
import { ComposioMeter } from "./usage.js";
import { LedgerStore, ledgerTools } from "./ledger.js";
import { Checkins, waitingLine, waitingOnKartik } from "./loops.js";
import { ScreenDesk, returnNote } from "./screen.js";
import { HeadsUps } from "./agenda.js";
import { WatchStore, afterSend, checkWatches, composioThreads, followUpTools, sendOf, type ThreadApi } from "./threads.js";

const env = loadEnv();
const state = new StateDir(env.dataDir);
state.ensure();
const inboxDir = state.path("inbox");
for (const dir of [env.workspace, inboxDir]) fs.mkdirSync(dir, { recursive: true });

const dbPath = state.path("peril.db");
const store = new PerilStore(dbPath);
const receipts = new ReceiptStore({ path: dbPath });
const audit = new AuditLog(state);
const approvals = new ApprovalStore(state);
const memory = new MemoryStore(state);
const scheduler = new Scheduler(state);
const policy = new PolicyEngine(perilPolicy(), { spentTodayUsd: () => audit.spentTodayUsd(env.owner.timezone) });

const config: InstinctConfig = defaultConfig();
config.owner = { name: env.owner.name, phones: env.owner.phone ? [env.owner.phone] : [], emails: env.owner.email ? [env.owner.email] : [], timezone: env.owner.timezone };
config.agent = { name: env.agentName };

const ownerSpace = store.getValue("owner-space");
let photonError: string | undefined;
// A bad Photon credential must not crash-loop the service: that keeps the Sprite awake and billing.
async function connectPhoton(photon: NonNullable<typeof env.photon>): Promise<PhotonLine | FakeLine> {
  try {
    return await PhotonLine.connect(photon, { phone: env.owner.phone, ...(ownerSpace ? { spaceId: ownerSpace } : {}) });
  } catch (error) {
    photonError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    process.stderr.write(`peril: Photon startup failed: ${photonError}. Running without iMessage until the secrets are fixed and the service restarts.\n`);
    return new FakeLine();
  }
}
const line = env.photon ? await connectPhoton(env.photon) : new FakeLine();
if (line instanceof FakeLine) process.stderr.write("peril: Photon is not configured; owner texts go to the dev log only\n");

const outbox: Outbox = { send: async (msg) => void (await line.text(msg.text)) };
const notifier = new OwnerNotifier({ state, audit, send: async (text) => {
  await line.text(text);
  approvals.clearPrompted();
} });
const holds = env.spriteSocket ? spriteHolds(env.spriteSocket) : noHolds;

const registry = new ToolRegistry();
let conductor: Conductor;
const watchers = new WatcherStore(state, env.firecrawl ? { firecrawl: firecrawlFetcher({ apiKey: env.firecrawl.apiKey }) } : {});
// image_generate needs a paid key; approval_settle is replaced by tapbacks and plain yes/no, settled in code.
registry.registerMany(coreTools({ memory, scheduler, approvals, audit, config, outbox, workspaceDir: env.workspace }).filter((t) => !["image_generate", "approval_settle"].includes(t.spec.name)));
registry.register(memorySearchTool(new MemoryIndex(state)));
const codes = new CodeBox();
registry.registerMany(codeTools({ codes, fill: agentBrowserFill, ask: async (t) => {
  await line.text(t);
  approvals.clearPrompted();
} }));
registry.registerMany(watcherTools({ watchers }));
if (env.firecrawl) registry.registerMany(firecrawlTools({ apiKey: env.firecrawl.apiKey }));
const screen = new ScreenDesk({
  cli: agentBrowserCli,
  publicUrl: env.publicUrl,
  holds,
  ask: async (t) => {
    await line.text(t);
    approvals.clearPrompted();
  },
  onReturn: (h, outcome, pageUrl) => {
    audit.append({ kind: "inbound", conversationKey: "owner", principal: "owner", detail: { screen: outcome, reason: h.reason } });
    // A checkout or login left half-done is unfinished work: the brief and the Sunday review chase it.
    // Only a link that ran out is unfinished; "Can't" is Kartik's own answer.
    if (outcome === "expired") {
      const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: env.owner.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + 24 * 3600 * 1000));
      ledger.upsert({ kind: "todo", title: `Finish: ${h.reason}`.slice(0, 120), merchant: URL.parse(pageUrl ?? "")?.host || "browser", due: tomorrow, source: "handover", note: "the screen link ran out before Kartik finished" });
    }
    conductor.noteForChat(returnNote(h, outcome, pageUrl, env.owner.name));
  },
});
registry.registerMany(browserTools({ cli: agentBrowserCli, busy: () => screen.busy() }));
registry.registerMany(screen.tools());
registry.registerMany(perilTools({ line, scopes: store, roots: [env.workspace, inboxDir], startDeepTask: (o) => conductor.startDeepTask(o), alert: (t, by) => conductor.alert(t, by), tasks: () => conductor.tasks() }));
const mailPlans = new MailPlanStore({ path: dbPath });
const unsubPlans = new UnsubPlanStore({ path: dbPath });
const calendarStore = new CalendarStore({ path: dbPath });
const watches = new WatchStore(dbPath);
let threadApi: ThreadApi | undefined;
let mailApi: MailApi | undefined;
const ledger = new LedgerStore({ path: dbPath });
const checkins = new Checkins(store);
const meter = new ComposioMeter({ store, alert: (text) => conductor.say(text, "initiative") });
let headsUps: HeadsUps | undefined;
if (env.composio) {
  const transport = meter.wrap(gatewayTransport({ baseUrl: env.composio.gatewayUrl }));
  registry.registerMany(appsTools({ transport, userId: env.composio.userId, toolkits: env.composio.toolkits }));
  if (env.composio.toolkits.some((t) => t.toLowerCase() === "gmail")) {
    const api = composioMail({ transport, userId: env.composio.userId });
    mailApi = api;
    registry.registerMany(mailTools({ api, plans: mailPlans }));
    threadApi = composioThreads({ transport, userId: env.composio.userId });
    registry.registerMany(followUpTools({ store: watches, api: threadApi, owner: env.owner.email ?? "" }));
    registry.registerMany(unsubscribeTools({ api, plans: mailPlans, unsubs: unsubPlans, owner: env.owner.email ?? "", memory: () => memory.readDurable() }));
  }
  if (env.composio.toolkits.some((t) => t.toLowerCase() === "googlecalendar")) {
    const calendarApi = composioCalendar({ transport, userId: env.composio.userId });
    registry.registerMany(calendarTools({ api: calendarApi, store: calendarStore, tz: env.owner.timezone }));
    headsUps = new HeadsUps({ api: calendarApi, tz: env.owner.timezone, state: { firstSight: (k) => store.firstSight(k), get: (k) => store.getValue(k), set: (k, v) => store.setValue(k, v) } });
  }
}

registry.registerMany(ledgerTools({ store: ledger, ...(mailApi ? { mail: mailApi } : {}), tz: env.owner.timezone, isTainted: (k) => store.isTainted(k) }));
const mcpPort = env.port + 1;
const mcpToken = randomBytes(24).toString("hex");
const brain = new Brain({
  spawn: () => spawnKiro({ bin: env.kiroBin, cwd: env.workspace }),
  cwd: env.workspace,
  models: { chat: env.models.chat, deep: env.models.deep, event: env.models.chat },
  mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
  mcpToken,
  onTaint: (key, source) => store.taint(key, source),
  sessions: new FileSessionStore(state.path("sessions.json")),
  isTainted: (key) => store.isTainted(key),
  perilToolNames: new Set(registry.all().map((t) => t.spec.name)),
  appsConnected: Boolean(env.composio),
});

const owner = { kind: "owner" as const, id: "owner", tier: "owner" as const, displayName: env.owner.name };
const classify = makeClassifier({ toolkits: env.composio?.toolkits ?? [], mailPlans, unsubPlans, calendar: calendarStore });
const guard = new Guard({
  registry,
  policy,
  approvals,
  audit,
  receipts,
  state,
  scopes: store,
  owner,
  classify,
  requestApproval: (a, call) => conductor.requestApproval(a, call),
  afterCall: ({ name, args, text }) => {
    const sent = sendOf(name, args, text);
    if (sent) afterSend(watches, { ...sent, now: new Date() });
  },
});

const tickUrl = env.publicUrl && env.tickKey ? `${env.publicUrl}/tick?key=${encodeURIComponent(env.tickKey)}` : undefined;
const planner = new WakePlanner({
  api: env.cronJob ? cronJobGateway({ baseUrl: env.cronJob.gatewayUrl }) : undefined,
  store: {
    get: () => JSON.parse(store.getValue("wake") ?? "{}") as { jobId?: number; nextAt?: string },
    set: (v) => store.setValue("wake", JSON.stringify(v)),
  },
  tickUrl,
  tz: env.owner.timezone,
});

conductor = new Conductor({
  owner: env.owner,
  agentName: env.agentName,
  quietHours: env.quietHours,
  line,
  brain,
  store,
  approvals,
  audit,
  memory,
  scheduler,
  notifier,
  holds,
  inboxDir,
  watchers,
  codes,
  runApproved: (call) => guard.call(call),
  checkins,
  briefingNotes: async (now) => {
    const parts: string[] = [];
    const due = ledger.dueSoon(env.owner.timezone, now);
    if (due.length) parts.push(`coming up from the ledger: ${due.map((d) => d.line).join("; ")}`);
    if (mailApi && env.owner.email) {
      const waiting = await waitingOnKartik(mailApi, env.owner.email, now).catch(() => []);
      if (waiting.length) parts.push(`people who may be waiting on Kartik's reply (check before mentioning): ${waiting.map(waitingLine).join("; ")}`);
    }
    if (env.firecrawl) {
      const credits = await firecrawlCredits({ apiKey: env.firecrawl.apiKey });
      if (credits.ok && credits.plan && credits.remaining < credits.plan * 0.2) parts.push(`Firecrawl has ${credits.remaining} of ${credits.plan} credits left until ${credits.ends.slice(0, 10)}; tell Kartik once and prefer web_fetch`);
    }
    const stale = approvals.pending().filter((a) => now.getTime() - Date.parse(a.createdAt) > 3 * 3600 * 1000);
    if (stale.length) parts.push(`still waiting for his 👍: ${stale.map((a) => a.summary).join("; ")}`);
    return { text: parts.length ? `\n[worked out in code, no tool call needed: ${parts.join(" | ")}]` : "", delivered: () => ledger.markReminded(due) };
  },
  reviewNotes: async (now) => {
    const parts: string[] = [];
    const items = ledger.list();
    if (items.length) parts.push(`ledger (${items.length} open): ${items.slice(0, 30).map((i) => `${i.id} ${i.kind} ${i.title}${i.amount !== undefined ? ` ${i.currency ?? "INR"} ${i.amount}` : ""}${i.due ? ` due ${i.due}` : ""}${i.every ? ` every ${i.every}` : ""}`).join("; ")}`);
    else parts.push("the ledger is empty: run money_scan first");
    const stalled = ledger.stalled(now);
    if (stalled.length) parts.push(`to-dos untouched for a week or more: ${stalled.map((i) => `${i.id} ${i.title} (since ${i.updatedAt.slice(0, 10)})`).join("; ")}`);
    if (mailApi && env.owner.email) {
      const waiting = await waitingOnKartik(mailApi, env.owner.email, now, 14).catch(() => []);
      if (waiting.length) parts.push(`threads with no reply from Kartik in 14 days: ${waiting.map(waitingLine).join("; ")}`);
    }
    const c = checkins.summary(now);
    if (c) parts.push(c);
    return `\n[worked out in code: ${parts.join(" | ")}]`;
  },
  nightlyNotes: (now) => {
    const c = checkins.summary(now);
    return c ? `\n[${c} Use this to tune what is worth a text.]` : "";
  },
  takeSkippedMail: () => {
    const counts = JSON.parse(store.getValue("skipped-mail") ?? "{}") as Record<string, number>;
    store.setValue("skipped-mail", undefined);
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([tab, n]) => `${tab} ${n}`).join(", ");
  },
  ...(headsUps ? { headsUps: { sync: (now: Date) => headsUps!.sync(now), due: (now: Date) => headsUps!.due(now), nextDue: (now: Date) => headsUps!.nextDue(now) } } : {}),
  ...(threadApi ? { followUps: { check: (now: Date) => checkWatches({ store: watches, api: threadApi!, owner: env.owner.email ?? "", now }), nextDue: () => watches.nextDue() } } : {}),
  ...(() => {
    const transcribe = whisperTranscriber({ whisperBin: process.env.PERIL_WHISPER_BIN ?? "whisper-cli", model: process.env.PERIL_WHISPER_MODEL ?? path.join(env.dataDir, "models", "ggml-base.bin") });
    return transcribe ? { transcribe } : {};
  })(),
  replan: async () => {
    try {
      await planner.plan(conductor.nextDue());
    } catch (error) {
      audit.append({ kind: "error", detail: { message: `wake planner: ${error instanceof Error ? error.message : String(error)}` } });
    }
  },
});

for (const seed of [
  { name: "briefing", cron: env.briefingCron, prompt: "Morning briefing. Follow the daily-brief skill: today's calendar, mail that needs Kartik, what is due from the ledger, people waiting on him, and approvals still open. Lead with what needs him; send NOTHING if nothing does." },
  { name: "nightly", cron: env.nightlyCron, prompt: "Nightly review (dreaming). Read today's journal, memory and the ledger. Keep MEMORY.md short: merge duplicates, drop facts whose date has passed, and turn what Kartik approved, turned down or corrected into one-line rules about what he wants. Close ledger items the journal shows are paid or cancelled. Propose at most 3 memory changes as one short text the owner can thumbs-up, or reply NOTHING." },
  { name: "weekly-review", cron: env.weeklyReviewCron, prompt: "Weekly life-admin review. Follow the weekly-review skill: look for money Kartik is wasting, renewals worth switching, loose ends and deadlines, and send at most three suggestions he can answer with a 👍 or a no, or reply NOTHING." },
]) {
  const existing = scheduler.list().find((e) => e.name === seed.name);
  // A new release can change what the built-in jobs do: replace the prompt, keep a time Kartik chose.
  if (existing && existing.prompt !== seed.prompt) scheduler.delete(existing.id);
  if (!existing || existing.prompt !== seed.prompt) scheduler.create({ ...seed, cron: existing?.cron ?? seed.cron, tz: existing?.tz ?? env.owner.timezone, enabled: true });
}

const onEvent = async (event: InboundEvent) => {
  process.stderr.write(`peril: inbound ${event.kind} from ${event.from.replace(/\d(?=\d{4})/g, "*")} owner=${conductor.isOwner(event.from)}\n`);
  try {
    await conductor.onInbound(event);
  } catch (error) {
    process.stderr.write(`peril: inbound handling failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  }
};
const pub = publicApp({
  agentName: env.agentName,
  extend: (app) => screen.routes(app),
  photonStatus: () => (line instanceof PhotonLine ? "ok" : photonError ? `failed: ${photonError}` : "not configured"),
  photonWebhook:
    line instanceof PhotonLine
      ? async (req) => {
          const res = await line.handleWebhook(req, onEvent);
          process.stderr.write(`peril: /photon webhook -> ${res.status}${res.status >= 400 ? " (check the webhook signing secret)" : ""}\n`);
          return res;
        }
      : undefined,
  tickKey: env.tickKey,
  onTick: () => conductor.onTick(),
  appEvents: env.composioWebhookSecret
    ? composioEventsHandler({
        secret: env.composioWebhookSecret,
        firstSight: (id) => store.firstSight(id),
        memory: () => memory.readDurable(),
        owner: env.owner.email ?? "",
        watched: (threadId) => {
          const w = threadId ? watches.get(threadId) : undefined;
          return w && (w.state === "watching" || w.state === "due") ? w : undefined;
        },
        onAny: (e) => {
          void meter.count("trigger");
          audit.append({ kind: "inbound", detail: { appEvent: e.slug, fields: Object.keys(e.data).sort().join(",") } });
          if (!headsUps || !e.slug.toUpperCase().startsWith("GOOGLECALENDAR_")) return;
          void (async () => {
            await headsUps!.sync(new Date(), true);
            await conductor.onTick();
          })().catch((error: unknown) => audit.append({ kind: "error", detail: { message: `agenda refresh: ${error instanceof Error ? error.message : String(error)}` } }));
        },
        onSkipped: (e) => {
          audit.append({ kind: "inbound", detail: { appEvent: e.slug, skipped: true } });
          if (!e.slug.toUpperCase().startsWith("GMAIL_")) return;
          const labels = Array.isArray(e.data.label_ids) ? e.data.label_ids.map(String) : [];
          const tab = labels.find((l) => l.startsWith("CATEGORY_"))?.slice(9).toLowerCase() ?? "other";
          const counts = JSON.parse(store.getValue("skipped-mail") ?? "{}") as Record<string, number>;
          counts[tab] = (counts[tab] ?? 0) + 1;
          store.setValue("skipped-mail", JSON.stringify(counts));
        },
        onImportant: (e, why) => {
          const threadId = String(e.data.thread_id ?? e.data.threadId ?? "");
          const w = threadId ? watches.get(threadId) : undefined;
          if (w && (w.state === "watching" || w.state === "due")) watches.move(threadId, "replied");
          return conductor.eventTurn({ id: e.id, source: e.slug, body: why.body, instruction: why.instruction ?? `New ${e.slug.toLowerCase().replace(/_/g, " ")} (${why.reason}). Decide whether Kartik needs to know now; if so, write one short text.` });
        },
      })
    : undefined,
});
const local = localApp(guard, { token: mcpToken });
if (line instanceof FakeLine) {
  // Local development only: with Photon configured this route does not exist.
  const devLine = line;
  local.post("/dev/tick", async (c) => c.json(await conductor.onTick()));
  local.post("/dev/say", async (c) => {
    const body = (await c.req.json()) as { text?: string };
    await onEvent({ kind: "text", id: `dev_${Date.now()}`, from: env.owner.phone, spaceId: "dev", at: new Date(), text: String(body.text ?? "") });
    await conductor.settle();
    return c.json({ sent: devLine.texts() });
  });
}

Bun.serve({
  port: env.port,
  hostname: "0.0.0.0",
  fetch: (req, server) => {
    const upgraded = screen.upgrade(req, server);
    return upgraded === "pass" ? pub.fetch(req) : upgraded;
  },
  websocket: screen.websocket,
});
Bun.serve({ port: mcpPort, hostname: "127.0.0.1", fetch: local.fetch });
await conductor.onTick();
process.stderr.write(`peril: listening on :${env.port}, MCP on 127.0.0.1:${mcpPort}, workspace ${path.resolve(env.workspace)}\n`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void Promise.race([conductor.settle(), Bun.sleep(10_000)]).finally(() => {
      brain.shutdown();
      process.exit(0);
    });
  });
}

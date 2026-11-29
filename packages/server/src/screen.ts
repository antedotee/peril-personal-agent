/**
 * Handing Peril's browser to Kartik. When a page needs him (a password, a payment, a
 * CAPTCHA), Kiro calls `browser_handover` and Peril texts him a link that works for
 * 15 minutes. The page shows agent-browser's own live stream, relayed through Peril, and
 * his taps and typing go straight to Chrome. Kiro's browser tools refuse while he has the
 * screen, and nothing he types is logged, stored, or shown to Kiro.
 *
 * agent-browser's stream listens on 127.0.0.1 and refuses browser origins other than
 * localhost. Peril connects to it as a server-side client, which sends no Origin, and
 * forwards only screen frames out and input events in.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { Hono } from "hono";
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool } from "@peril/core";
import type { BrowserCli } from "./browser.js";
import type { Holds } from "./holds.js";
import { endedPage, screenPage } from "./screen-page.js";

export const HANDOVER_MS = 15 * 60_000;
/** agent-browser's default viewport, restored when Kartik hands the screen back. */
const DESKTOP_VIEWPORT = ["1280", "720"] as const;
const FROM_CHROME: ReadonlySet<string> = new Set(["frame", "url", "status"]);
const TO_CHROME: ReadonlySet<string> = new Set(["input_mouse", "input_keyboard", "input_touch", "ack", "config"]);
const MAX_INPUT_CHARS = 4096;
const MAX_QUEUED = 50;

export type HandoverOutcome = "done" | "failed" | "expired";
export interface Handover {
  token: string;
  reason: string;
  startedAt: number;
  expiresAt: number;
}
export interface Viewer {
  token: string;
  upstream?: UpstreamSocket;
  queued: string[];
}
/** The part of a WebSocket client the relay uses. Tests pass a fake. */
export interface UpstreamSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
}

export interface ScreenDeskDeps {
  cli: BrowserCli;
  /** The Sprite's public URL. Without it there is no link to text. */
  publicUrl: string | undefined;
  /** Text Kartik. */
  ask: (text: string) => Promise<void>;
  /** Kartik handed the screen back, or the link ran out. */
  onReturn: (handover: Handover, outcome: HandoverOutcome, pageUrl: string | undefined) => void;
  holds: Holds;
  now?: () => number;
  ttlMs?: number;
  connect?: (url: string) => UpstreamSocket;
}

interface StreamStatus {
  enabled: boolean;
  connected: boolean;
  port: number | undefined;
}

/** Read `agent-browser stream status --json`, which wraps its answer as `{ success, data }`. */
export function parseStreamStatus(out: string): StreamStatus | undefined {
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    const parsed = JSON.parse(out.slice(start, end + 1)) as Record<string, unknown>;
    const data = (typeof parsed.data === "object" && parsed.data !== null ? parsed.data : parsed) as Record<string, unknown>;
    return { enabled: data.enabled === true, connected: data.connected === true, port: typeof data.port === "number" ? data.port : undefined };
  } catch {
    return undefined;
  }
}

/** The note the chat session gets when the screen comes back. */
export function returnNote(h: Handover, outcome: HandoverOutcome, pageUrl: string | undefined, owner: string): string {
  const where = pageUrl ? ` The browser is on ${pageUrl}.` : "";
  switch (outcome) {
    case "done":
      return `(${owner} handed the screen back after "${h.reason}" and says it's done.${where} Snapshot the page, check it worked, and carry on.)`;
    case "failed":
      return `(${owner} handed the screen back after "${h.reason}" and says he couldn't do it.${where} Don't hand the screen over again for this step. Tell him in one line where things stand.)`;
    case "expired":
      return `(The screen link for "${h.reason}" ran out before ${owner} tapped Done.${where} Ask him once whether to try again.)`;
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function sameToken(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const clamp = (n: unknown, lo: number, hi: number, fallback: number) => (typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback);

export class ScreenDesk {
  private current: Handover | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private readonly viewers = new Set<ServerWebSocket<Viewer>>();
  private keepAwake: ReturnType<typeof setInterval> | undefined;
  private resized = false;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly connect: (url: string) => UpstreamSocket;

  constructor(private readonly deps: ScreenDeskDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.ttl = deps.ttlMs ?? HANDOVER_MS;
    this.connect = deps.connect ?? ((url) => new WebSocket(url) as unknown as UpstreamSocket);
  }

  /** Why Kiro's browser tools must wait, or undefined while Peril has the browser. */
  busy(): string | undefined {
    const h = this.active();
    return h ? `Kartik has the screen for "${h.reason}". Don't touch the browser until a note says he handed it back; reply NOTHING for now.` : undefined;
  }

  active(): Handover | undefined {
    const h = this.current;
    if (h && this.now() >= h.expiresAt) {
      void this.finish(h.token, "expired");
      return undefined;
    }
    return h;
  }

  private find(token: string | undefined): Handover | undefined {
    const h = this.active();
    return h && sameToken(token, h.token) ? h : undefined;
  }

  private link(h: Handover): string {
    return `${this.deps.publicUrl}/screen/${h.token}`;
  }

  private async streamPort(): Promise<{ ok: true; port: number } | { ok: false; why: string }> {
    const read = async () => parseStreamStatus((await this.deps.cli(["stream", "status", "--json"])).out);
    let status = await read();
    if (status && !status.enabled) {
      await this.deps.cli(["stream", "enable"]);
      status = await read();
    }
    if (!status?.port) return { ok: false, why: "Peril's browser has no live stream right now. Open the page with browser_open first." };
    if (!status.connected) return { ok: false, why: "No page is open in Peril's browser. Open it with browser_open first." };
    return { ok: true, port: status.port };
  }

  /** Start a handover, or return the open one. */
  async open(reason: string): Promise<{ ok: true; link: string; again: boolean } | { ok: false; why: string }> {
    if (!this.deps.publicUrl) return { ok: false, why: "PERIL_PUBLIC_URL is not set, so there is no link to send. Tell Kartik to do this step on his own phone." };
    const existing = this.active();
    if (existing) return { ok: true, link: this.link(existing), again: true };
    const stream = await this.streamPort();
    if (!stream.ok) return stream;
    const now = this.now();
    const h: Handover = { token: randomBytes(24).toString("base64url"), reason, startedAt: now, expiresAt: now + this.ttl };
    this.current = h;
    this.expiry = setTimeout(() => void this.finish(h.token, "expired"), this.ttl);
    return { ok: true, link: this.link(h), again: false };
  }

  /** End a handover once. Closes the viewers, puts the desktop viewport back, and tells the chat session. */
  async finish(token: string, outcome: HandoverOutcome): Promise<boolean> {
    const h = this.current;
    if (!h || h.token !== token) return false;
    this.current = undefined;
    clearTimeout(this.expiry);
    const text = outcome === "expired" ? "This link has run out. Text Peril if you still need the screen." : "Back with Peril. You can close this tab.";
    for (const ws of [...this.viewers]) {
      if (ws.data.token !== token) continue;
      ws.send(JSON.stringify({ type: "ended", text }));
      ws.close();
    }
    if (this.resized) {
      this.resized = false;
      await this.deps.cli(["set", "viewport", ...DESKTOP_VIEWPORT]);
    }
    const url = await this.deps.cli(["get", "url"]);
    this.deps.onReturn(h, outcome, url.ok ? url.out.trim().slice(0, 300) : undefined);
    return true;
  }

  tools(): RegisteredTool[] {
    return [
      defineTool({
        name: "browser_handover",
        label: "Hand Kartik the screen",
        description:
          "Use when the page needs Kartik himself: a password, a card or UPI payment, a CAPTCHA, or any step you must not do. Texts him a link that shows this browser live on his phone for 15 minutes; he does the step and taps Done. You never see what he types. After calling it, reply NOTHING; a note tells you when he hands the screen back.",
        parameters: Type.Object({
          reason: Type.String({ description: "What he needs to do, with the site and any amount, e.g. 'Log in to IndiGo' or 'Pay ₹438 and place the Swiggy order'" }),
        }),
        meta: { capabilities: ["computer.use"], group: "computer", describe: (a) => `hand over the screen: ${String((a as { reason?: unknown }).reason ?? "")}` },
        execute: async ({ reason }) => {
          const why = reason.replace(/\s+/g, " ").trim().slice(0, 140) || "Finish this step";
          const r = await this.open(why);
          if (!r.ok) return { content: [{ type: "text", text: r.why }], isError: true };
          const h = this.current!;
          await this.deps.ask(`${r.again ? "Still waiting on you" : "Over to you"}: ${h.reason}\n${r.link}\nTap Done there when you're finished. The link works for ${Math.max(1, Math.ceil((h.expiresAt - this.now()) / 60_000))} minutes.`);
          return textResult("Kartik has the link. Reply NOTHING and end your turn. A note will tell you when he hands the screen back.");
        },
      }),
    ];
  }

  /** The viewer page and the Done button, on the public app. */
  routes(app: Hono): void {
    const noStore = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
    app.get("/screen/:token", (c) => {
      const h = this.find(c.req.param("token"));
      if (!h) return c.html(endedPage(), 410, noStore);
      const nonce = randomBytes(16).toString("base64");
      const wss = this.deps.publicUrl ? ` ${this.deps.publicUrl.replace(/^http/, "ws")}` : "";
      const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'${wss}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      const minutesLeft = Math.max(1, Math.ceil((h.expiresAt - this.now()) / 60_000));
      return c.html(screenPage({ nonce, reason: h.reason, minutesLeft }), 200, { ...noStore, "content-security-policy": csp });
    });
    app.post("/screen/:token/done", async (c) => {
      const h = this.find(c.req.param("token"));
      if (!h) return c.json({ ok: false }, 410, noStore);
      const body = (await c.req.json().catch(() => ({}))) as { outcome?: unknown };
      await this.finish(h.token, body.outcome === "failed" ? "failed" : "done");
      return c.json({ ok: true }, 200, noStore);
    });
  }

  /**
   * Upgrade `/screen/<token>/ws` to the relay socket. Returns "pass" for every other path,
   * undefined once upgraded, or the refusal.
   */
  upgrade(req: Request, server: Server<Viewer>): Response | undefined | "pass" {
    const m = new URL(req.url).pathname.match(/^\/screen\/([^/]+)\/ws$/);
    if (!m) return "pass";
    const h = this.find(m[1]);
    if (!h) return new Response("ended", { status: 410 });
    // Only the viewer page may open the socket; a page elsewhere that learned the link may not.
    if (!this.deps.publicUrl || req.headers.get("origin") !== new URL(this.deps.publicUrl).origin) return new Response("forbidden", { status: 403 });
    return server.upgrade(req, { data: { token: h.token, queued: [] } }) ? undefined : new Response("upgrade failed", { status: 400 });
  }

  readonly websocket: WebSocketHandler<Viewer> = {
    open: (ws) => {
      this.viewers.add(ws);
      this.holdAwake();
      void this.attach(ws);
    },
    message: (ws, raw) => this.fromViewer(ws, typeof raw === "string" ? raw : raw.toString()),
    close: (ws) => {
      this.viewers.delete(ws);
      ws.data.upstream?.close();
      this.holdAwake();
    },
  };

  /** Keep the Sprite awake while Kartik is looking, and let it pause once he leaves. */
  private holdAwake(): void {
    if (this.viewers.size > 0) {
      void this.deps.holds.hold("screen", "5m");
      this.keepAwake ??= setInterval(() => void this.deps.holds.hold("screen", "5m"), 60_000);
      return;
    }
    clearInterval(this.keepAwake);
    this.keepAwake = undefined;
    void this.deps.holds.release("screen");
  }

  private async attach(ws: ServerWebSocket<Viewer>): Promise<void> {
    const stream = await this.streamPort();
    if (!stream.ok) {
      ws.send(JSON.stringify({ type: "ended", text: "Peril's browser isn't running. Text Peril to start again." }));
      ws.close();
      await this.finish(ws.data.token, "failed");
      return;
    }
    if (ws.readyState !== 1) return;
    // agent-browser sends a URL only on navigation, so tell the page where Chrome is now.
    const here = await this.deps.cli(["get", "url"]);
    if (here.ok && ws.readyState === 1) ws.send(JSON.stringify({ type: "url", url: here.out.trim().slice(0, 2000) }));
    const up = this.connect(`ws://127.0.0.1:${stream.port}/?pacing=ack&maxFps=8`);
    ws.data.upstream = up;
    up.onopen = () => {
      for (const m of ws.data.queued.splice(0)) up.send(m);
    };
    up.onmessage = (e) => {
      if (typeof e.data !== "string" || ws.readyState !== 1) return;
      let type: unknown;
      try {
        type = (JSON.parse(e.data) as { type?: unknown }).type;
      } catch {
        return;
      }
      if (typeof type === "string" && FROM_CHROME.has(type)) ws.send(e.data);
    };
    // The viewer page reconnects on its own.
    up.onclose = () => {
      if (ws.readyState === 1) ws.close();
    };
    up.onerror = () => undefined;
  }

  private fromViewer(ws: ServerWebSocket<Viewer>, text: string): void {
    if (!this.find(ws.data.token)) return void ws.close();
    if (text.length > MAX_INPUT_CHARS) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === "viewport") return void this.fit(msg.width, msg.height);
    if (typeof msg.type !== "string" || !TO_CHROME.has(msg.type)) return;
    const up = ws.data.upstream;
    if (up && up.readyState === 1) up.send(text);
    else if (ws.data.queued.length < MAX_QUEUED) ws.data.queued.push(text);
  }

  /**
   * Size the page to Kartik's phone, so sites lay out for it. Headless Chrome draws at
   * least 500 CSS pixels wide, so a narrower phone sees the page scaled down a little.
   */
  private async fit(width: unknown, height: unknown): Promise<void> {
    const asked = clamp(width, 300, 600, 390);
    const w = Math.max(500, asked);
    // Keep the phone's shape so the scaled page still fills the screen.
    const h = clamp(typeof height === "number" ? (height * w) / asked : undefined, 400, 1400, 900);
    const r = await this.deps.cli(["set", "viewport", String(w), String(h), "2"]);
    if (r.ok) this.resized = true;
  }
}

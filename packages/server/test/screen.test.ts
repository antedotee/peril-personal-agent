import { afterEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { ToolContext } from "@peril/core";
import { browserTools, type BrowserCli } from "../src/browser.js";
import { noHolds } from "../src/holds.js";
import { ScreenDesk, parseStreamStatus, returnNote, type Handover, type HandoverOutcome, type Viewer } from "../src/screen.js";

const ctx: ToolContext = { principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Kartik" }, conversationKey: "owner", channel: "imessage", now: () => new Date() };
const STATUS = (port: number, enabled = true) => ({ ok: true, out: JSON.stringify({ success: true, data: { connected: true, enabled, port, screencasting: false }, error: null }) });

function desk(opts: { publicUrl?: string | undefined; port?: number; now?: () => number; ttlMs?: number } = {}) {
  const calls: string[][] = [];
  const texts: string[] = [];
  const returns: { h: Handover; outcome: HandoverOutcome; url: string | undefined }[] = [];
  const cli: BrowserCli = async (args) => {
    calls.push(args);
    if (args[0] === "stream" && args[1] === "status") return STATUS(opts.port ?? 9223);
    if (args[0] === "get" && args[1] === "url") return { ok: true, out: "https://www.goindigo.in/profile" };
    return { ok: true, out: "ok" };
  };
  const screen = new ScreenDesk({
    cli,
    publicUrl: "publicUrl" in opts ? opts.publicUrl : "https://peril.example",
    holds: noHolds,
    ask: async (t) => void texts.push(t),
    onReturn: (h, outcome, url) => void returns.push({ h, outcome, url }),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}),
  });
  const app = new Hono();
  screen.routes(app);
  const handover = screen.tools().find((t) => t.spec.name === "browser_handover")!.spec;
  const token = () => texts.at(-1)!.match(/\/screen\/([\w-]+)/)![1]!;
  return { screen, app, calls, texts, returns, cli, token, hand: (reason: string) => handover.execute({ reason }, ctx) };
}

describe("parseStreamStatus", () => {
  it("reads agent-browser's wrapped JSON and tolerates noise around it", () => {
    expect(parseStreamStatus(`warn\n${STATUS(60698).out}\n`)).toEqual({ enabled: true, connected: true, port: 60698 });
    expect(parseStreamStatus("not json")).toBeUndefined();
  });
});

describe("browser_handover", () => {
  it("texts Kartik a link and refuses Kiro's browser tools until he taps Done", async () => {
    const d = desk();
    const out = await d.hand("Log in to IndiGo");
    expect(JSON.stringify(out)).toContain("NOTHING");
    expect(d.texts[0]).toContain("Log in to IndiGo");
    expect(d.texts[0]).toMatch(/https:\/\/peril\.example\/screen\/[\w-]{32}/);

    const tools = new Map(browserTools({ cli: d.cli, busy: () => d.screen.busy() }).map((t) => [t.spec.name, t.spec]));
    const before = d.calls.length;
    const refused = await tools.get("browser_snapshot")!.execute({}, ctx);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("Kartik has the screen");
    expect(d.calls.length).toBe(before);

    const page = await d.app.request(`/screen/${d.token()}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("Log in to IndiGo");

    const done = await d.app.request(`/screen/${d.token()}/done`, { method: "POST", body: JSON.stringify({ outcome: "done" }), headers: { "content-type": "application/json" } });
    expect(done.status).toBe(200);
    expect(d.returns).toHaveLength(1);
    expect(d.returns[0]!.outcome).toBe("done");
    expect(d.returns[0]!.url).toBe("https://www.goindigo.in/profile");
    expect(d.screen.busy()).toBeUndefined();
    expect((await tools.get("browser_snapshot")!.execute({}, ctx)).isError).toBeFalsy();
    expect((await d.app.request(`/screen/${d.token()}`)).status).toBe(410);
  });

  it("refuses a wrong token and ends only once", async () => {
    const d = desk();
    await d.hand("Pay ₹438 on Swiggy");
    expect((await d.app.request("/screen/wrong")).status).toBe(410);
    expect((await d.app.request(`/screen/${d.token()}x`)).status).toBe(410);
    const post = () => d.app.request(`/screen/${d.token()}/done`, { method: "POST", body: JSON.stringify({ outcome: "failed" }) });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(410);
    expect(d.returns.map((r) => r.outcome)).toEqual(["failed"]);
  });

  it("texts the same link again while one is open", async () => {
    const d = desk();
    await d.hand("Log in to IndiGo");
    const first = d.token();
    await d.hand("Log in to IndiGo");
    expect(d.token()).toBe(first);
    expect(d.texts[1]).toStartWith("Still waiting on you");
  });

  it("runs out after the time limit and tells the chat session", async () => {
    let t = 0;
    const d = desk({ now: () => t });
    await d.hand("Log in to IndiGo");
    t = 16 * 60_000;
    expect(d.screen.busy()).toBeUndefined();
    await Bun.sleep(0);
    expect(d.returns.map((r) => r.outcome)).toEqual(["expired"]);
    expect((await d.app.request(`/screen/${d.token()}`)).status).toBe(410);
  });

  it("says so when there is no public URL or no open page", async () => {
    expect(JSON.stringify(await desk({ publicUrl: undefined }).hand("Log in"))).toContain("PERIL_PUBLIC_URL");
    const d = desk();
    const closed: BrowserCli = async () => ({ ok: true, out: JSON.stringify({ success: true, data: { connected: false, enabled: true, port: 1 } }) });
    const s = new ScreenDesk({ cli: closed, publicUrl: "https://p.example", holds: noHolds, ask: async () => undefined, onReturn: () => undefined });
    expect(JSON.stringify(await s.tools()[0]!.spec.execute({ reason: "Log in" }, ctx))).toContain("browser_open");
    expect(d.texts).toHaveLength(0);
  });

  it("writes a note that tells Kiro what to do next", () => {
    const h: Handover = { token: "t", reason: "Log in to IndiGo", startedAt: 0, expiresAt: 1 };
    expect(returnNote(h, "done", "https://x", "Kartik")).toContain("Snapshot the page");
    expect(returnNote(h, "failed", undefined, "Kartik")).toContain("Don't hand the screen over again");
    expect(returnNote(h, "expired", undefined, "Kartik")).toContain("ran out");
  });
});

describe("the relay socket", () => {
  const servers: { stop: (force?: boolean) => void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  /** A stand-in for agent-browser's stream server: it sends a frame, a console line and a URL, and records input. */
  function fakeChrome() {
    const received: string[] = [];
    const origins: (string | null)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        origins.push(req.headers.get("origin"));
        return srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: "console", text: "secret log" }));
          ws.send(JSON.stringify({ type: "frame", seq: 1, data: "AAAA", metadata: { deviceWidth: 390, deviceHeight: 700 } }));
          ws.send(JSON.stringify({ type: "url", url: "https://www.goindigo.in/login" }));
        },
        message(_ws, m) {
          received.push(String(m));
        },
      },
    });
    servers.push(server);
    return { port: server.port!, received, origins };
  }

  async function relay() {
    const chrome = fakeChrome();
    let d: ReturnType<typeof desk> | undefined;
    const server = Bun.serve<Viewer>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => {
        const r = d!.screen.upgrade(req, srv);
        return r === "pass" ? d!.app.fetch(req) : r;
      },
      websocket: {
        open: (ws) => d!.screen.websocket.open!(ws),
        message: (ws, m) => d!.screen.websocket.message(ws, m),
        close: (ws, code, reason) => d!.screen.websocket.close!(ws, code, reason),
      },
    });
    servers.push(server);
    const publicUrl = `http://127.0.0.1:${server.port}`;
    d = desk({ port: chrome.port, publicUrl });
    await d.hand("Log in to IndiGo");
    return { d, chrome, publicUrl, wsUrl: `ws://127.0.0.1:${server.port}/screen/${d.token()}/ws` };
  }

  function open(url: string, origin: string) {
    const ws = new WebSocket(url, { headers: { origin } } as unknown as string[]);
    const got: Record<string, unknown>[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)) as Record<string, unknown>);
    const opened = new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error("refused"));
      ws.onclose = () => rej(new Error("refused"));
    });
    return { ws, got, opened };
  }

  it("forwards frames and URLs, drops everything else, and passes only input to Chrome", async () => {
    const { d, chrome, publicUrl, wsUrl } = await relay();
    const v = open(wsUrl, publicUrl);
    await v.opened;
    v.ws.send(JSON.stringify({ type: "viewport", width: 393, height: 690 }));
    v.ws.send(JSON.stringify({ type: "input_keyboard", eventType: "char", text: "a" }));
    v.ws.send(JSON.stringify({ type: "command", action: "eval", script: "1" }));
    v.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await Bun.sleep(300);
    expect(v.got.map((m) => m.type)).toEqual(["url", "frame", "url"]);
    expect(v.got[0]).toEqual({ type: "url", url: "https://www.goindigo.in/profile" });
    expect(chrome.received.map((m) => (JSON.parse(m) as { type: string }).type)).toEqual(["input_keyboard", "ack"]);
    expect(chrome.origins).toEqual([null]);
    expect(d.calls).toContainEqual(["set", "viewport", "500", "878", "2"]);

    await d.app.request(`/screen/${d.token()}/done`, { method: "POST", body: JSON.stringify({ outcome: "done" }) });
    await Bun.sleep(100);
    expect(v.got.at(-1)).toMatchObject({ type: "ended" });
    expect(v.ws.readyState).toBe(WebSocket.CLOSED);
    expect(d.calls).toContainEqual(["set", "viewport", "1280", "720"]);
  });

  it("refuses a socket from another origin", async () => {
    const { wsUrl } = await relay();
    await expect(open(wsUrl, "https://evil.example").opened).rejects.toThrow("refused");
  });
});

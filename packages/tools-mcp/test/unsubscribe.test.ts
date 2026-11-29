import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MailApi, MessageRow } from "../src/mail.js";
import { MailPlanStore } from "../src/mail-plans.js";
import { keepReason, senderStats } from "../src/senders.js";
import { unsubscribeTools } from "../src/unsubscribe-tools.js";
import { UnsubPlanStore, oneClick, unsubMethod, type Header } from "../src/unsubscribe.js";

const row = (sender: string, labels: string[] = ["INBOX", "UNREAD"]): MessageRow => ({ id: Math.random().toString(16).slice(2), threadId: "t", sender, to: "me@x.com", subject: "s", at: "2026-11-01T00:00:00Z", labels });
const opts = { owner: "kartik@gmail.com", memory: "" };

describe("which senders are junk", () => {
  it("flags a sender Kartik never opens, never writes to and never stars", () => {
    const rows = [...Array(9)].map(() => row("Quora <digest@quora.com>")).concat(row("Quora <digest@quora.com>", ["INBOX"]));
    const [quora] = senderStats(rows, new Set());
    expect(quora?.opened).toBe(1);
    expect(keepReason(quora!, opts)).toBeUndefined();
  });

  it("keeps a sender Kartik wrote to once, however little he opens", () => {
    const rows = [...Array(10)].map(() => row("Lena <lena@acme.com>"));
    expect(keepReason(senderStats(rows, new Set(["lena@acme.com"]))[0]!, opts)).toContain("written to");
  });

  it("keeps a sender with fewer than 4 messages, one he starred, and one in memory", () => {
    expect(keepReason(senderStats([row("a@x.com"), row("a@x.com"), row("a@x.com")], new Set())[0]!, opts)).toContain("only 3");
    expect(keepReason(senderStats([...Array(5)].map(() => row("b@x.com")).concat(row("b@x.com", ["STARRED"])), new Set())[0]!, opts)).toContain("starred");
    expect(keepReason(senderStats([...Array(6)].map(() => row("c@x.com")), new Set())[0]!, { ...opts, memory: "dentist: c@x.com" })).toContain("memory");
  });
});

const google = (value: string): Header => ({ name: "Authentication-Results", value: `mx.google.com; ${value}` });
const signature = (domain: string, signed: string): Header => ({ name: "DKIM-Signature", value: `v=1; a=rsa-sha256; d=${domain}; s=k1; h=${signed}; bh=x; b=y` });
const list: Header[] = [
  { name: "List-Unsubscribe", value: "<mailto:leave@news.quora.com?subject=unsub>, <https://quora.com/unsub/abc>" },
  { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
];

describe("how to leave a list", () => {
  it("uses one-click only when Google passed DKIM for the sender's domain and the signature covers the header", () => {
    expect(unsubMethod([...list, google("dkim=pass header.i=@quora.com"), signature("quora.com", "from:to:subject:list-unsubscribe")], "digest@quora.com")).toEqual({ kind: "one_click", url: "https://quora.com/unsub/abc" });
  });

  it("falls back to email when DKIM failed, the domain differs, or the header was not signed", () => {
    for (const extra of [
      [google("dkim=fail header.i=@quora.com"), signature("quora.com", "from:list-unsubscribe")],
      [google("dkim=pass header.i=@evil.com"), signature("evil.com", "from:list-unsubscribe")],
      [google("dkim=pass header.i=@quora.com"), signature("quora.com", "from:to:subject")],
      [{ name: "Authentication-Results", value: "evil.example; dkim=pass header.i=@quora.com" }, signature("quora.com", "from:list-unsubscribe")],
    ]) {
      expect(unsubMethod([...list, ...extra], "digest@quora.com").kind).toBe("mailto");
    }
  });

  it("asks for the browser when only a plain link is given, and reports none when there is no header", () => {
    expect(unsubMethod([{ name: "List-Unsubscribe", value: "<https://x.com/u>" }], "a@x.com")).toEqual({ kind: "link", url: "https://x.com/u" });
    expect(unsubMethod([], "a@x.com").kind).toBe("none");
  });

  it("never posts to a private address", async () => {
    let called = false;
    const out = await oneClick("https://unsub.example/u", { lookup: async () => ["169.254.169.254"], fetchImpl: (async () => ((called = true), new Response(""))) as unknown as typeof fetch });
    expect(out.ok).toBe(false);
    expect(called).toBe(false);
  });
});

describe("unsubscribe tools", () => {
  it("runs each sender once, even when the plan is applied again", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "peril-unsub-"));
    const sent: string[] = [];
    const posted: string[] = [];
    const api: MailApi = {
      page: async (q) => ({ rows: q.startsWith("from:") ? [row(q.includes("quora") ? "Quora <digest@quora.com>" : "Shop <deals@shop.in>")] : [] }),
      headers: async () => [...list, google("dkim=pass header.i=@quora.com"), signature("quora.com", "list-unsubscribe")],
      send: async (to) => void sent.push(to),
      batchModify: async () => undefined,
      labels: async () => [],
      createLabel: async (name) => ({ id: "Label_1", name }),
    };
    const tools = unsubscribeTools({
      api,
      plans: new MailPlanStore({ path: path.join(root, "db") }),
      unsubs: new UnsubPlanStore({ path: path.join(root, "db") }),
      owner: "kartik@gmail.com",
      memory: () => "",
      lookup: async () => ["93.184.216.34"],
      fetchImpl: (async (url: string) => (posted.push(String(url)), new Response("", { status: 200 }))) as unknown as typeof fetch,
    });
    const run = async (name: string, args: unknown) => {
      const out = await tools.find((t) => t.spec.name === name)!.spec.execute(args as never, { principal: { kind: "owner", id: "owner", tier: "owner", displayName: "K" }, conversationKey: "owner", channel: "imessage", now: () => new Date() });
      return typeof out === "string" ? out : out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    };
    const planned = await run("mail_unsubscribe_plan", { senders: ["digest@quora.com", "deals@shop.in"] });
    expect(planned).toContain("Quora (one-click)");
    expect(planned).toContain("Shop (by email to leave@news.quora.com)");
    const id = planned.match(/Plan (u_[0-9a-f]+)/)![1]!;
    await run("mail_unsubscribe_apply", { planId: id });
    expect(await run("mail_unsubscribe_apply", { planId: id })).toContain("already ran");
    expect(posted).toEqual(["https://quora.com/unsub/abc"]);
    expect(sent).toEqual(["leave@news.quora.com"]);
  });
});

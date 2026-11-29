import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalStore, AuditLog, PolicyEngine, ReceiptStore, StateDir, ToolRegistry, perilPolicy, type Approval, type Principal } from "@peril/core";
import { makeClassifier } from "../src/classify.js";
import { Guard, type Scope, type ScopeState } from "../src/guard.js";
import { mailTools, parseRawHeaders, planSummary, type MailApi, type MessageRow } from "../src/mail.js";
import { MailPlanStore } from "../src/mail-plans.js";

const owner: Principal = { kind: "owner", id: "owner", tier: "owner", displayName: "Kartik" };

/** A mailbox in memory. Every query matches every message; tests seed only what they search. */
class FakeMailbox implements MailApi {
  readonly labels_ = new Map<string, Set<string>>();
  readonly batches: Array<{ ids: string[]; add: string[]; remove: string[] }> = [];
  readonly created: string[] = [];
  private readonly senders = new Map<string, string>();

  seed(n: number, opts: { labels?: string[]; sender?: string; prefix?: string } = {}): string[] {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = `${opts.prefix ?? "m"}${this.labels_.size.toString(16).padStart(6, "0")}`;
      this.labels_.set(id, new Set(opts.labels ?? ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]));
      this.senders.set(id, opts.sender ?? "Swiggy <noreply@swiggy.in>");
      ids.push(id);
    }
    return ids;
  }

  has(id: string, label: string): boolean {
    return this.labels_.get(id)?.has(label) ?? false;
  }

  async page(_query: string, pageToken?: string, max = 500): Promise<{ rows: MessageRow[]; next?: string }> {
    const all = [...this.labels_.keys()];
    const start = Number(pageToken ?? 0);
    const rows = all.slice(start, start + max).map((id) => ({ id, threadId: id, sender: this.senders.get(id)!, to: "kartikyadavstand@gmail.com", subject: `subject ${id}`, at: "2026-11-29T10:00:00Z", labels: [...this.labels_.get(id)!] }));
    const next = start + max < all.length ? String(start + max) : undefined;
    return { rows, ...(next ? { next } : {}) };
  }

  async batchModify(ids: string[], add: string[], remove: string[]): Promise<void> {
    expect(ids.length).toBeLessThanOrEqual(1000);
    this.batches.push({ ids, add, remove });
    for (const id of ids) {
      const set = this.labels_.get(id)!;
      for (const l of add) set.add(l);
      for (const l of remove) set.delete(l);
    }
  }

  async labels() {
    return [{ id: "INBOX", name: "INBOX" }, { id: "Label_7", name: "Receipts" }, ...this.created.map((name, i) => ({ id: `Label_${100 + i}`, name }))];
  }

  async headers() {
    return [];
  }

  async send() {}

  async createLabel(name: string) {
    this.created.push(name);
    return { id: `Label_${99 + this.created.length}`, name };
  }
}

class Scopes implements ScopeState {
  ownerTurn = true;
  kind: Scope["kind"] = "chat";
  readonly tainted = new Set<string>();
  get(key: string): Scope { return { key, kind: this.kind, ownerTurn: this.ownerTurn }; }
  isTainted(key: string) { return this.tainted.has(key); }
  taint(key: string) { this.tainted.add(key); }
}

function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peril-mail-"));
  const state = new StateDir(root);
  state.ensure();
  const mailbox = new FakeMailbox();
  const plans = new MailPlanStore({ path: path.join(root, "peril.db") });
  const registry = new ToolRegistry();
  registry.registerMany(mailTools({ api: mailbox, plans }));
  const scopes = new Scopes();
  const asked: Approval[] = [];
  const approvals = new ApprovalStore(state);
  const guard = new Guard({
    registry,
    policy: new PolicyEngine(perilPolicy()),
    approvals,
    audit: new AuditLog(state),
    receipts: new ReceiptStore({ path: path.join(root, "peril.db") }),
    state,
    scopes,
    owner,
    classify: makeClassifier({ toolkits: ["gmail"], mailPlans: plans }),
    requestApproval: async (a) => void asked.push(a),
  });
  const call = async (name: string, args: unknown) => {
    const out = await guard.call({ name, args, scope: "owner" });
    return { ...out, text: out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
  };
  const planId = (text: string) => text.match(/Plan (p_[0-9a-f]+)/)?.[1] ?? "";
  return { mailbox, plans, scopes, asked, approvals, call, planId };
}

describe("mail tools", () => {
  it("archives 2,000 messages with one approval and two batch calls of at most 1000", async () => {
    const r = rig();
    r.mailbox.seed(2000);
    const planned = await r.call("mail_organize_plan", { action: "archive", query: "category:promotions" });
    expect(planned.text).toContain("archive 2000 emails, mostly Swiggy 2000");
    const first = await r.call("mail_organize_apply", { planId: r.planId(planned.text) });
    expect(first.text).toContain("Waiting");
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]?.summary).toBe("archive 2000 emails, mostly Swiggy 2000");
    expect(r.mailbox.batches).toHaveLength(0);
    r.approvals.resolve(r.asked[0]!.token, true);
    expect((await r.call("mail_organize_apply", { planId: r.planId(planned.text) })).text).toContain("Done");
    expect(r.mailbox.batches.map((b) => b.ids.length)).toEqual([1000, 1000]);
    expect([...r.mailbox.labels_.values()].every((l) => !l.has("INBOX"))).toBe(true);
  });

  it("runs a small plan Kartik asked for at once, and asks for the same plan when he did not", async () => {
    const r = rig();
    r.mailbox.seed(25);
    const id = r.planId((await r.call("mail_organize_plan", { action: "mark_read", query: "from:swiggy" })).text);
    r.scopes.ownerTurn = false;
    expect((await r.call("mail_organize_apply", { planId: id })).text).toContain("Waiting");
    r.scopes.ownerTurn = true;
    expect((await r.call("mail_organize_apply", { planId: id })).text).toContain("Done");
    expect(r.mailbox.batches).toEqual([{ ids: expect.any(Array), add: [], remove: ["UNREAD"] }]);
  });

  it("asks before a 26-message plan even when Kartik asked for it", async () => {
    const r = rig();
    r.mailbox.seed(26);
    const id = r.planId((await r.call("mail_organize_plan", { action: "archive", query: "x" })).text);
    expect((await r.call("mail_organize_apply", { planId: id })).text).toContain("Waiting");
  });

  it("leaves out messages already in the target state, so undo cannot change them", async () => {
    const r = rig();
    r.mailbox.seed(10);
    const archived = r.mailbox.seed(5, { labels: ["CATEGORY_PROMOTIONS"] });
    const id = r.planId((await r.call("mail_organize_plan", { action: "archive", query: "x" })).text);
    expect(r.plans.get(id)?.messageIds).toHaveLength(10);
    await r.call("mail_organize_apply", { planId: id });
    const later = r.mailbox.seed(3, { labels: ["CATEGORY_PROMOTIONS"] });
    expect((await r.call("mail_undo", {})).text).toContain("Undone");
    expect([...archived, ...later].every((m) => !r.mailbox.has(m, "INBOX"))).toBe(true);
    expect(r.plans.get(id)?.messageIds.every((m) => r.mailbox.has(m, "INBOX"))).toBe(true);
  });

  it("does nothing the second time a plan is applied or undone", async () => {
    const r = rig();
    r.mailbox.seed(4);
    const id = r.planId((await r.call("mail_organize_plan", { action: "star", query: "x" })).text);
    await r.call("mail_organize_apply", { planId: id });
    expect((await r.call("mail_organize_apply", { planId: id })).text).toContain("already applied");
    await r.call("mail_undo", { planId: id });
    expect((await r.call("mail_undo", { planId: id })).text).toContain("already undone");
    expect(r.mailbox.batches).toHaveLength(2);
  });

  it("labels with an existing label, creates a missing one, and refuses system labels", async () => {
    const r = rig();
    r.mailbox.seed(3, { labels: ["INBOX"] });
    const existing = await r.call("mail_organize_plan", { action: "label", query: "x", label: "receipts" });
    expect(r.plans.get(r.planId(existing.text))?.action.labelId).toBe("Label_7");
    const fresh = await r.call("mail_organize_plan", { action: "label", query: "x", label: "Travel" });
    expect(r.mailbox.created).toEqual(["Travel"]);
    expect(fresh.text).toContain('label 3 emails "Travel"');
    const system = await r.call("mail_organize_plan", { action: "unlabel", query: "x", label: "INBOX" });
    expect(system.isError).toBe(true);
  });

  it("counts every match instead of stopping at one page, and marks the result as outside content", async () => {
    const r = rig();
    r.mailbox.seed(640);
    const out = await r.call("mail_search", { query: "category:promotions is:unread", show: 2 });
    expect(out.text).toContain("640 messages match");
    expect(out.text).toMatch(/<external id="[0-9a-f]{16}" source="gmail">/);
    expect(r.scopes.isTainted("owner")).toBe(true);
  });

  it("refuses to apply a plan from an event session", async () => {
    const r = rig();
    r.mailbox.seed(2);
    const id = r.planId((await r.call("mail_organize_plan", { action: "archive", query: "x" })).text);
    r.scopes.kind = "event";
    expect((await r.call("mail_organize_apply", { planId: id })).isError).toBe(true);
    expect(r.mailbox.batches).toHaveLength(0);
  });
});

describe("planSummary", () => {
  it("names the top three senders by count", () => {
    const row = (sender: string): MessageRow => ({ id: sender, threadId: "t", sender, to: "", subject: "", at: "", labels: [] });
    const rows = [...Array(3)].map(() => row("Myntra <a@myntra.com>")).concat([row("noreply@zomato.com"), ...[...Array(5)].map(() => row('"Swiggy" <b@swiggy.in>'))]);
    expect(planSummary({ kind: "archive" }, rows)).toBe("archive 9 emails, mostly Swiggy 5, Myntra 3, zomato.com 1");
  });
});

describe("parseRawHeaders", () => {
  it("reads folded headers and stops at the body", () => {
    const raw = "From: Insta <a@mail.instagram.com>\r\nList-Unsubscribe: <https://x.com/u?a=1>,\r\n <mailto:u@x.com>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nList-Unsubscribe: <https://body.example>";
    const h = parseRawHeaders(raw);
    expect(h.find((x) => x.name === "List-Unsubscribe")?.value).toBe("<https://x.com/u?a=1>, <mailto:u@x.com>");
    expect(h.filter((x) => x.name === "List-Unsubscribe")).toHaveLength(1);
  });
});

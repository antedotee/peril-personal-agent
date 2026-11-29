/**
 * Find the senders Kartik never reads and leave their lists in one approval. The read
 * rates are computed in code; Kiro only decides which senders to propose.
 */
import { Type } from "typebox";
import { defineTool, textResult, type Lookup, type RegisteredTool } from "@peril/core";
import { PLAN_CAP, collect, planSummary, type MailApi } from "./mail.js";
import { MAIL_ACTIONS, type MailPlanStore } from "./mail-plans.js";
import { addressOf, keepReason, senderStats } from "./senders.js";
import { methodWords, oneClick, unsubMethod, type UnsubPlan, type UnsubPlanStore, type UnsubSender } from "./unsubscribe.js";

const CATEGORIES = ["promotions", "updates", "social", "forums", "all"] as const;

export function unsubscribeTools(opts: {
  api: MailApi;
  plans: MailPlanStore;
  unsubs: UnsubPlanStore;
  owner: string;
  memory: () => string;
  fetchImpl?: typeof fetch;
  lookup?: Lookup;
  now?: () => Date;
}): RegisteredTool[] {
  const { api, plans, unsubs } = opts;
  const now = opts.now ?? (() => new Date());

  const senders = defineTool({
    name: "mail_senders",
    label: "Who sends mail and is it read",
    description:
      "Rank who sent Kartik mail in the last N days with how much he opened, whether he ever wrote to them, and whether each looks like junk: at least 4 messages, under 20% opened, never replied to or starred, and not in memory. Use before proposing unsubscribes.",
    parameters: Type.Object({
      days: Type.Optional(Type.Number({ description: "How far back, 7 to 365. Default 90." })),
      category: Type.Optional(Type.Union(CATEGORIES.map((c) => Type.Literal(c)), { description: "Gmail tab to look at. Default promotions." })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: () => "rank mail senders" },
    execute: async ({ days, category }) => {
      const span = Math.max(7, Math.min(365, Math.round(days ?? 90)));
      const tab: string = category ?? "promotions";
      const query = `newer_than:${span}d -in:sent${tab === "all" ? "" : ` category:${tab}`}`;
      const { rows, more } = await collect(api, query, PLAN_CAP);
      const sent = await collect(api, "in:sent newer_than:365d", 500);
      const sentTo = new Set(sent.rows.flatMap((r) => r.to.split(",").map((t) => addressOf(t)).filter(Boolean)));
      const stats = senderStats(rows, sentTo);
      const memory = opts.memory();
      const lines = stats.slice(0, 25).map((s) => {
        const keep = keepReason(s, { owner: opts.owner, memory });
        const rate = Math.round((100 * s.opened) / s.received);
        return `${keep ? "keep" : "JUNK"} | ${s.name} <${s.address}> | ${s.received} sent | ${rate}% opened${keep ? ` | ${keep}` : ""}`;
      });
      const junk = stats.filter((s) => !keepReason(s, { owner: opts.owner, memory })).length;
      return textResult(
        [`${more ? `More than ${rows.length}` : rows.length} messages from ${stats.length} senders in ${tab}, last ${span} days. ${junk} look like junk.`, "verdict | sender | sent | opened | why kept", ...lines].join("\n"),
      );
    },
  });

  const plan = defineTool({
    name: "mail_unsubscribe_plan",
    label: "Plan unsubscribes",
    description:
      "Plan leaving the mailing lists of these sender addresses, read from each sender's newest message. With archive=true it also plans archiving their mail in the inbox. Nothing happens yet; then call mail_unsubscribe_apply with the plan id.",
    parameters: Type.Object({
      senders: Type.Array(Type.String({ description: "Sender email address" }), { minItems: 1, maxItems: 30 }),
      archive: Type.Optional(Type.Boolean({ description: "Also archive their mail in the inbox" })),
    }),
    meta: { capabilities: ["email.read"], group: "apps", describe: (a) => `plan unsubscribes: ${((a as { senders?: unknown[] }).senders ?? []).join(", ")}` },
    execute: async ({ senders: addresses, archive }) => {
      const list: UnsubSender[] = [];
      const missing: string[] = [];
      for (const raw of [...new Set(addresses.map((a) => addressOf(a)))]) {
        const newest = (await api.page(`from:${raw}`, undefined, 1)).rows[0];
        if (!newest) {
          missing.push(raw);
          continue;
        }
        const method = unsubMethod(await api.headers(newest.id), raw);
        list.push({ address: raw, name: newest.sender.replace(/<[^>]*>/, "").replace(/"/g, "").trim() || raw, method });
      }
      if (list.length === 0) return { content: [{ type: "text", text: `No mail found from ${missing.join(", ")}.` }], isError: true };
      let archivePlanId: string | undefined;
      let archived = 0;
      if (archive) {
        const query = `in:inbox from:(${list.map((s) => s.address).join(" OR ")})`;
        const { rows } = await collect(api, query, PLAN_CAP);
        const targets = rows.filter((r) => MAIL_ACTIONS.archive.applies(new Set(r.labels), { kind: "archive" }));
        if (targets.length) {
          archivePlanId = plans.create({ action: { kind: "archive" }, query, messageIds: targets.map((r) => r.id), summary: planSummary({ kind: "archive" }, targets) }, now()).id;
          archived = targets.length;
        }
      }
      const summary = `unsubscribe from ${list.map((s) => `${s.name} (${methodWords(s.method)})`).join(", ")}${archived ? `, and archive their ${archived} emails` : ""}`;
      const made = unsubs.create({ senders: list, ...(archivePlanId ? { archivePlanId } : {}), summary }, now());
      return textResult(
        [`Plan ${made.id}: ${summary}.`, ...(missing.length ? [`No mail found from ${missing.join(", ")}, so they are left out.`] : []), `Call mail_unsubscribe_apply with planId ${made.id}. It waits for Kartik's thumbs-up.`].join("\n"),
      );
    },
  });

  const apply = defineTool({
    name: "mail_unsubscribe_apply",
    label: "Unsubscribe",
    description: "Run an unsubscribe plan. Always waits for Kartik's thumbs-up. Senders that need a click on their site come back for the browser.",
    parameters: Type.Object({ planId: Type.String() }),
    meta: { capabilities: ["email.read", "plans.commit"], group: "apps", describe: (a) => unsubText(unsubs, a) },
    execute: async ({ planId }) => {
      const found = unsubs.get(planId);
      if (!found) return { content: [{ type: "text", text: `No plan ${planId}. Make one with mail_unsubscribe_plan.` }], isError: true };
      if (found.state === "applied") return textResult(`Plan ${found.id} already ran:\n${outcomeLines(found).join("\n")}`);
      const senders = found.senders.map((s) => ({ ...s }));
      for (const s of senders) {
        if (s.outcome === "done") continue;
        const result = await leave(s, api, opts);
        s.outcome = result.outcome;
        s.detail = result.detail;
        if (s.outcome === "done") unsubs.recordUnsubscribed(s.address, s.method.kind, now());
        unsubs.saveSenders(found.id, senders);
      }
      let archiveLine = "";
      const archivePlan = found.archivePlanId ? plans.get(found.archivePlanId) : undefined;
      if (archivePlan?.state === "planned") {
        const row = MAIL_ACTIONS.archive;
        for (let i = 0; i < archivePlan.messageIds.length; i += 1000) await api.batchModify(archivePlan.messageIds.slice(i, i + 1000), row.add(archivePlan.action), row.remove(archivePlan.action));
        plans.advance(archivePlan.id, "applied", now());
        archiveLine = `Archived: ${archivePlan.summary}. Undo with mail_undo planId ${archivePlan.id}.`;
      }
      unsubs.markApplied(found.id);
      const done = { ...found, senders };
      return textResult([ownerLine(senders, archivePlan?.messageIds.length ?? 0), ...outcomeLines(done), ...(archiveLine ? [archiveLine] : [])].join("\n"));
    },
  });

  return [senders, plan, apply];
}

async function leave(s: UnsubSender, api: MailApi, opts: { fetchImpl?: typeof fetch; lookup?: Lookup }): Promise<{ outcome: NonNullable<UnsubSender["outcome"]>; detail: string }> {
  switch (s.method.kind) {
    case "one_click": {
      const r = await oneClick(s.method.url, opts);
      return r.ok ? { outcome: "done", detail: `one-click, ${r.detail}` } : { outcome: "failed", detail: r.detail };
    }
    case "mailto":
      try {
        await api.send(s.method.to, s.method.subject, s.method.body);
        return { outcome: "done", detail: `emailed ${s.method.to}` };
      } catch (error) {
        return { outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    case "link":
      return { outcome: "needs_browser", detail: s.method.url };
    case "none":
      return { outcome: "no_link", detail: "the sender gives no unsubscribe link; a Gmail filter that skips the inbox would stop it reaching you" };
    default: {
      const _exhaustive: never = s.method;
      return _exhaustive;
    }
  }
}

/** The first line is what Kartik reads after his thumbs-up. */
function ownerLine(senders: readonly UnsubSender[], archived: number): string {
  const names = (o: UnsubSender["outcome"]) => senders.filter((s) => s.outcome === o).map((s) => s.name);
  const parts = [`unsubscribed from ${names("done").join(", ") || "none"}`];
  if (names("needs_browser").length) parts.push(`${names("needs_browser").join(", ")} need a click on their site, I can do that in the browser`);
  if (names("no_link").length) parts.push(`${names("no_link").join(", ")} give no unsubscribe link, a filter can keep them out of the inbox`);
  if (names("failed").length) parts.push(`${names("failed").join(", ")} failed`);
  if (archived) parts.push(`archived ${archived} emails`);
  return parts.join(". ");
}

function outcomeLines(plan: UnsubPlan): string[] {
  return plan.senders.map((s) => `${s.name} <${s.address}>: ${s.outcome ?? "not run"}${s.detail ? ` (${s.detail})` : ""}`);
}

function unsubText(unsubs: UnsubPlanStore, args: unknown): string {
  const id = typeof args === "object" && args !== null ? String((args as { planId?: unknown }).planId ?? "") : "";
  return unsubs.get(id)?.summary ?? `unsubscribe plan ${id}`;
}

import type { Capability } from "@peril/core";
import { classifyAppCall } from "./apps.js";
import { FREE_PLAN_SIZE } from "./mail.js";
import type { MailPlanStore } from "./mail-plans.js";
import type { UnsubPlanStore } from "./unsubscribe.js";
import { whenText, type CalendarStore } from "./calendar.js";
import type { CallTraits, Classifier } from "./guard.js";

type Row = Omit<CallTraits, "capabilities">;

const PLAIN: Row = { sideEffect: false, taints: false, blockedWhenTainted: false };

/** The only tools an event session (an email, a calendar change, a watcher hit) may call. */
const EVENT_TOOLS: ReadonlySet<string> = new Set(["memory_read", "memory_search", "apps_search", "apps_execute", "mail_search", "calendar_agenda", "calendar_respond", "schedule_list", "watcher_list", "audit_read", "ledger_add", "ledger_list", "alert_owner", "calendar_book"]);

/** Tools whose behaviour differs from PLAIN. Capabilities come from each tool's own meta. */
const ROWS: Readonly<Record<string, Row>> = {
  web_fetch: { ...PLAIN, taints: true, source: "web" },
  web_search: { ...PLAIN, taints: true, source: "web search" },
  firecrawl_search: { ...PLAIN, taints: true, source: "firecrawl search" },
  firecrawl_read: { ...PLAIN, taints: true, source: "web page" },
  browser_open: { ...PLAIN, taints: true, source: "web page" },
  browser_snapshot: { ...PLAIN, taints: true, source: "web page" },
  browser_submit: { ...PLAIN, sideEffect: true },
  mail_search: { ...PLAIN, taints: true, source: "gmail" },
  mail_organize_plan: { ...PLAIN, taints: true, source: "gmail" },
  mail_senders: { ...PLAIN, taints: true, source: "gmail" },
  calendar_agenda: { ...PLAIN, taints: true, source: "google calendar" },
  meet_create: { ...PLAIN, sideEffect: true },
  mail_unsubscribe_plan: { ...PLAIN, taints: true, source: "gmail" },
  money_scan: { ...PLAIN, taints: true, source: "gmail" },
  ledger_list: { ...PLAIN, taints: true, source: "ledger" },
  // Lasting writes that outside text could have shaped: the owner confirms them in a tainted session.
  memory_write: { ...PLAIN, askWhenTainted: true },
  journal_append: { ...PLAIN, askWhenTainted: true },
  schedule_create: { ...PLAIN, askWhenTainted: true },
  watcher_create: { ...PLAIN, askWhenTainted: true },
  mail_follow_up: { ...PLAIN, askWhenTainted: true },
};

function field(args: unknown, key: string): string {
  const v = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
  return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
}

/** The full payload of a lasting write, so the owner approves exactly what will be saved. */
function confirmText(name: string, args: unknown): string | undefined {
  switch (name) {
    case "memory_write":
      return `remember: "${field(args, "text")}"`;
    case "journal_append":
      return `add to the journal: "${field(args, "text")}"`;
    case "schedule_create":
      return scheduleText(args);
    case "watcher_create":
      return watchText(args);
    case "mail_follow_up":
      return `follow up on email thread ${field(args, "threadId")} in ${field(args, "days") || "3"} days${field(args, "note") ? ` (${field(args, "note")})` : ""}`;
    case "browser_submit":
      return `${field(args, "what")} (button "${field(args, "label")}" on ${field(args, "url")})`;
    default:
      return undefined;
  }
}

const SAY = "say:";

/** `remind you "pay the bill" at Mon 30 Nov, 10:00am IST`; any other prompt is shown in full as a job to run. */
export function scheduleText(args: unknown): string {
  const prompt = field(args, "prompt");
  const tz = field(args, "tz") || "Asia/Kolkata";
  const what = prompt.startsWith(SAY) ? `remind you "${prompt.slice(SAY.length).trim()}"` : `run "${prompt}"`;
  const cron = field(args, "cron");
  if (cron) return `${what} on the repeating schedule ${cron} (${tz})`;
  const at = field(args, "at");
  return `${what} at ${at ? whenText(at, "", tz, tz === "Asia/Kolkata" ? "IST" : tz) : "(no time given)"}`;
}

const OPS: Record<string, string> = { lt: "drops below", gt: "goes above", eq: "equals", contains: "shows", changed: "changes" };

/** `watch "BLR-Goa fares" on www.google.com and text you when it drops below 3500, every 3 hours`. */
export function watchText(args: unknown): string {
  const a = (typeof args === "object" && args !== null ? args : {}) as { description?: unknown; spec?: { url?: unknown; condition?: { op?: unknown; value?: unknown } }; everyMinutes?: unknown };
  const url = String(a.spec?.url ?? "");
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const op = String(a.spec?.condition?.op ?? "changed");
  const value = a.spec?.condition?.value;
  const when = op === "changed" ? "it changes" : `it ${OPS[op] ?? op} ${value === undefined ? "" : String(value)}`.trim();
  const minutes = Number(a.everyMinutes);
  const every = !Number.isFinite(minutes) ? "" : minutes % 60 === 0 ? `, every ${minutes / 60 === 1 ? "hour" : `${minutes / 60} hours`}` : `, every ${minutes} min`;
  const label = String(a.description ?? "").trim();
  return `watch ${label ? `"${label}" on ` : ""}${host || "(no page given)"} and text you when ${when}${every}`;
}

export function makeClassifier(opts: { toolkits: readonly string[]; mailPlans?: MailPlanStore; unsubPlans?: UnsubPlanStore; calendar?: CalendarStore }): Classifier {
  return ({ name, args, tool }) => {
    const refuseIn = EVENT_TOOLS.has(name) ? undefined : (["event"] as const);
    if (name === "mail_organize_apply") {
      const plan = opts.mailPlans?.get(field(args, "planId"));
      const big = !plan || plan.messageIds.length > FREE_PLAN_SIZE;
      const capabilities: Capability[] = big ? ["email.read", "plans.commit"] : ["email.read"];
      return { ...PLAIN, capabilities, askUnlessOwnerTurn: true, ...(plan ? { approvalText: plan.summary } : {}), ...(refuseIn ? { refuseIn } : {}) };
    }
    const calendar = calendarRow(name, args, opts.calendar);
    if (calendar) return { ...calendar, ...(refuseIn ? { refuseIn } : {}) };
    if (name === "mail_unsubscribe_apply") {
      const plan = opts.unsubPlans?.get(field(args, "planId"));
      const emails = plan?.senders.some((s) => s.method.kind === "mailto") ?? true;
      const capabilities: Capability[] = ["email.read", "plans.commit", ...(emails ? (["email.send"] as const) : [])];
      return { ...PLAIN, capabilities, ...(plan ? { approvalText: plan.summary } : {}), ...(refuseIn ? { refuseIn } : {}) };
    }
    const base = name === "apps_execute" ? classifyAppCall(args, opts.toolkits) : { ...(ROWS[name] ?? PLAIN), capabilities: [...tool.spec.meta.capabilities] as Capability[] };
    const approvalText = confirmText(name, args);
    return { ...base, ...(approvalText ? { approvalText } : {}), ...(refuseIn ? { refuseIn } : {}) };
  };
}

/** Calendar writes: Peril's own guest-free holds run at once; anything a guest sees asks. */
function calendarRow(name: string, args: unknown, store: CalendarStore | undefined): CallTraits | undefined {
  const id = field(args, "eventId");
  const ownHold = Boolean(id && store?.isOwnHold(id));
  const list = (key: string) => {
    const v = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
    return Array.isArray(v) ? v.length : 0;
  };
  const write = (asks: boolean, extra: Capability[] = []): CallTraits => ({ ...PLAIN, sideEffect: true, capabilities: ["calendar.write", ...(asks ? (["plans.commit", ...extra] as Capability[]) : [])] });
  switch (name) {
    case "calendar_book":
      return write(list("guests") > 0);
    case "calendar_change":
      return write(!ownHold || list("addGuests") > 0);
    case "calendar_cancel":
      return write(!ownHold, ["data.delete"]);
    case "calendar_respond":
      return write(true);
    default:
      return undefined;
  }
}

export const classify: Classifier = makeClassifier({ toolkits: ["gmail", "googlecalendar"] });

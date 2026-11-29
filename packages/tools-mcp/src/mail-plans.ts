/**
 * Bulk mail changes as plans. A plan records the exact message ids when it is made, so the
 * owner approves the same messages that change, and undo touches only those. A plan moves
 * planned -> applied -> undone and never back. Every step is a label change, which Gmail
 * applies idempotently, so a step that is retried after a crash converges.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

export type ActionKind = "archive" | "move_to_inbox" | "mark_read" | "mark_unread" | "star" | "unstar" | "label" | "unlabel";

export interface MailAction {
  kind: ActionKind;
  /** Custom label id (Label_123) for label and unlabel. */
  labelId?: string;
  /** The label's name, for the text the owner reads. */
  labelName?: string;
}

interface ActionRow {
  verb: string;
  add: (a: MailAction) => string[];
  remove: (a: MailAction) => string[];
  /** The message is in the state this action changes. Others are left out of the plan. */
  applies: (labels: ReadonlySet<string>, a: MailAction) => boolean;
  inverse: ActionKind;
}

const none = (): string[] => [];
const label = (a: MailAction): string[] => (a.labelId ? [a.labelId] : []);

export const MAIL_ACTIONS: Readonly<Record<ActionKind, ActionRow>> = {
  archive: { verb: "archive", add: none, remove: () => ["INBOX"], applies: (l) => l.has("INBOX"), inverse: "move_to_inbox" },
  move_to_inbox: { verb: "move back to the inbox", add: () => ["INBOX"], remove: none, applies: (l) => !l.has("INBOX"), inverse: "archive" },
  mark_read: { verb: "mark read", add: none, remove: () => ["UNREAD"], applies: (l) => l.has("UNREAD"), inverse: "mark_unread" },
  mark_unread: { verb: "mark unread", add: () => ["UNREAD"], remove: none, applies: (l) => !l.has("UNREAD"), inverse: "mark_read" },
  star: { verb: "star", add: () => ["STARRED"], remove: none, applies: (l) => !l.has("STARRED"), inverse: "unstar" },
  unstar: { verb: "unstar", add: none, remove: () => ["STARRED"], applies: (l) => l.has("STARRED"), inverse: "star" },
  label: { verb: "label", add: label, remove: none, applies: (l, a) => !l.has(a.labelId ?? ""), inverse: "unlabel" },
  unlabel: { verb: "remove the label from", add: none, remove: label, applies: (l, a) => l.has(a.labelId ?? ""), inverse: "label" },
};

export function describeAction(a: MailAction, count: number): string {
  const what = `${count} email${count === 1 ? "" : "s"}`;
  if (a.kind === "label") return `label ${what} "${a.labelName ?? a.labelId}"`;
  if (a.kind === "unlabel") return `remove the label "${a.labelName ?? a.labelId}" from ${what}`;
  return `${MAIL_ACTIONS[a.kind].verb} ${what}`;
}

export type PlanState = "planned" | "applied" | "undone";

export interface MailPlan {
  id: string;
  action: MailAction;
  query: string;
  messageIds: string[];
  /** What the owner reads: "archive 214 emails, mostly Swiggy 40, Myntra 22". */
  summary: string;
  state: PlanState;
  createdAt: string;
  appliedAt?: string;
  undoneAt?: string;
}

interface Row {
  id: string;
  action: string;
  query: string;
  message_ids: string;
  summary: string;
  state: PlanState;
  created_at: string;
  applied_at: string | null;
  undone_at: string | null;
}

const NEXT: Readonly<Record<PlanState, PlanState | undefined>> = { planned: "applied", applied: "undone", undone: undefined };

export class MailPlanStore {
  private readonly db: Database;

  constructor(opts: { path: string }) {
    this.db = new Database(opts.path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS mail_plans (
      id TEXT PRIMARY KEY, action TEXT NOT NULL, query TEXT NOT NULL, message_ids TEXT NOT NULL,
      summary TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, applied_at TEXT, undone_at TEXT)`);
  }

  create(plan: Omit<MailPlan, "id" | "state" | "createdAt">, now = new Date()): MailPlan {
    const id = `p_${randomBytes(3).toString("hex")}`;
    this.db
      .query("INSERT INTO mail_plans (id, action, query, message_ids, summary, state, created_at) VALUES (?, ?, ?, ?, ?, 'planned', ?)")
      .run(id, JSON.stringify(plan.action), plan.query, JSON.stringify(plan.messageIds), plan.summary, now.toISOString());
    return this.get(id)!;
  }

  get(id: string): MailPlan | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM mail_plans WHERE id = ?").get(id.trim());
    return row ? fromRow(row) : undefined;
  }

  /** The newest plan that was applied and not undone, for "undo that". */
  lastApplied(): MailPlan | undefined {
    const row = this.db.query<Row, []>("SELECT * FROM mail_plans WHERE state = 'applied' ORDER BY applied_at DESC LIMIT 1").get();
    return row ? fromRow(row) : undefined;
  }

  /** Move a plan one step forward. Moving it to the state it is already in is a no-op; any other move throws. */
  advance(id: string, to: PlanState, now = new Date()): MailPlan {
    const plan = this.get(id);
    if (!plan) throw new Error(`no plan ${id}`);
    if (plan.state === to) return plan;
    if (NEXT[plan.state] !== to) throw new Error(`plan ${id} is ${plan.state} and cannot become ${to}`);
    const column = to === "applied" ? "applied_at" : "undone_at";
    this.db.query(`UPDATE mail_plans SET state = ?, ${column} = ? WHERE id = ?`).run(to, now.toISOString(), id);
    return this.get(id)!;
  }
}

function fromRow(row: Row): MailPlan {
  return {
    id: row.id,
    action: JSON.parse(row.action) as MailAction,
    query: row.query,
    messageIds: JSON.parse(row.message_ids) as string[],
    summary: row.summary,
    state: row.state,
    createdAt: row.created_at,
    ...(row.applied_at ? { appliedAt: row.applied_at } : {}),
    ...(row.undone_at ? { undoneAt: row.undone_at } : {}),
  };
}

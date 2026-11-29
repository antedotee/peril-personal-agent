/**
 * Tools only the server can provide, because they need the iMessage line or the brain:
 * sending a file to the owner and handing a long job to a deep session.
 */
import fs from "node:fs";
import { Type } from "typebox";
import { defineTool, resolveWorkspacePath, textResult, type RegisteredTool } from "@peril/core";
import type { OwnerLine } from "@peril/channel";
import type { ScopeState } from "@peril/tools-mcp";

export interface PerilToolDeps {
  line: OwnerLine;
  scopes: ScopeState;
  /** Directories Peril may send files from. */
  roots: string[];
  startDeepTask: (opts: { brief: string; tainted: boolean }) => string;
  /** Text Kartik something that cannot wait, with one re-text after 30 minutes of silence. */
  alert?: (text: string, mattersBy?: Date) => Promise<"sent" | "morning">;
  tasks: () => Array<{ key: string; brief: string; state: string; startedAt: string; finishedAt?: string; result?: string }>;
}

export function perilTools(deps: PerilToolDeps): RegisteredTool[] {
  const alert = defineTool({
    name: "alert_owner",
    label: "Urgent text to Kartik",
    description:
      "Text Kartik something that cannot wait for the morning brief, and text it once more after 30 minutes if he has not answered. Only for: a flight, train or booking changed or cancelled; something due or expiring today; a free trial turning paid within 24 hours; a security alert on his accounts; a person who needs his answer today. Everything else goes in your normal reply or the brief. In quiet hours it goes out only when matters_by is before morning.",
    parameters: Type.Object({
      text: Type.String({ description: "One short line: what happened and what he should do" }),
      matters_by: Type.Optional(Type.String({ description: "ISO time by which he must act, if known" })),
    }),
    meta: { capabilities: ["owner.relay"], group: "owner", describe: (a) => `urgent: ${String((a as { text?: unknown }).text ?? "")}` },
    execute: async ({ text, matters_by }, ctx) => {
      if (!deps.alert) return { content: [{ type: "text", text: "Urgent texts are not available here; say it in your reply." }], isError: true };
      // Urgency that outside text (an email, a page) could have written never breaks quiet hours.
      const trusted = !deps.scopes.isTainted(ctx.conversationKey) && !ctx.conversationKey.startsWith("event:");
      const by = trusted && matters_by && !Number.isNaN(Date.parse(matters_by)) ? new Date(matters_by) : undefined;
      const outcome = await deps.alert(text, by);
      return textResult(outcome === "sent" ? "Texted Kartik as urgent. Reply NOTHING now; do not repeat it." : "It is quiet hours and this can wait, so it goes out at 8am. Reply NOTHING.");
    },
  });
  const sendFile = defineTool({
    name: "send_file",
    label: "Send a file",
    description: "Send a file you made (PDF, CSV, image, HTML) to the owner as an iMessage attachment. Give a path inside the workspace.",
    parameters: Type.Object({
      path: Type.String({ description: "Path relative to the workspace, or absolute inside it" }),
      caption: Type.Optional(Type.String({ description: "One short line sent after the file" })),
    }),
    meta: { capabilities: ["files.read", "owner.relay"], group: "files", describe: (a) => `send file ${String((a as { path?: unknown }).path ?? "")}` },
    execute: async ({ path, caption }) => {
      const resolved = deps.roots.map((root) => resolveWorkspacePath(root, path)).find((p) => p !== undefined && fs.existsSync(p));
      if (!resolved) return { content: [{ type: "text", text: `No such file in the workspace: ${path}` }], isError: true };
      await deps.line.file(resolved, caption);
      return textResult(`Sent ${path} to the owner.`);
    },
  });

  const deepTask = defineTool({
    name: "start_deep_task",
    label: "Start deep work",
    description:
      "Hand a long job (multi-step research, building a file or page) to a separate session on the strongest model. Returns at once; the result is texted to the owner when done. Keep chatting meanwhile.",
    parameters: Type.Object({ brief: Type.String({ description: "Everything the worker needs: goal, constraints, what to send back" }) }),
    meta: { capabilities: ["converse"], group: "system", describe: (a) => `deep task: ${String((a as { brief?: unknown }).brief ?? "").slice(0, 80)}` },
    execute: async ({ brief }, ctx) => {
      const key = deps.startDeepTask({ brief, tainted: deps.scopes.isTainted(ctx.conversationKey) });
      return textResult(`Started ${key}. Tell the owner in a few words that you're on it; the result arrives on its own.`);
    },
  });

  const taskStatus = defineTool({
    name: "task_status",
    label: "Background task status",
    description: "List background tasks from start_deep_task, newest first: running, done (with what it texted the owner), failed, or interrupted by a restart. Use when the owner asks whether a task finished.",
    parameters: Type.Object({}),
    meta: { capabilities: ["converse"], group: "system", describe: () => "check background tasks" },
    execute: async () => {
      const list = deps.tasks().slice(0, 8);
      if (list.length === 0) return textResult("No background tasks.");
      return textResult(list.map((t) => `${t.key} | ${t.state} | started ${t.startedAt.slice(0, 16)}${t.finishedAt ? ` | finished ${t.finishedAt.slice(0, 16)}` : ""} | ${t.brief}${t.result ? ` | ${t.result}` : ""}`).join("\n"));
    },
  });

  return [alert, sendFile, deepTask, taskStatus];
}

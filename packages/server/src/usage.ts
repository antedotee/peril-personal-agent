/**
 * Composio's free plan allows 10,000 tool calls a month, and Composio has no API that reports
 * usage. Peril counts what it can see: every tool execution it sends, and every trigger event
 * it receives (counted too, in case Composio bills those). Kartik gets one text a month when
 * the total passes 80%. Plain code; no model call.
 */
import type { ComposioTransport } from "@peril/tools-mcp";

export const COMPOSIO_MONTHLY_CALLS = 10_000;
const WARN_AT = 0.8;

export interface UsageStore {
  getValue(k: string): string | undefined;
  setValue(k: string, v: string | undefined): void;
}

export type UsageKind = "exec" | "trigger";

function month(d: Date): string {
  return d.toISOString().slice(0, 7);
}

export class ComposioMeter {
  constructor(private readonly opts: { store: UsageStore; alert: (text: string) => Promise<void>; limit?: number; now?: () => Date }) {}

  private get limit(): number {
    return this.opts.limit ?? COMPOSIO_MONTHLY_CALLS;
  }

  snapshot(at: Date = (this.opts.now ?? (() => new Date()))()): { month: string; exec: number; trigger: number; total: number; limit: number } {
    const m = month(at);
    const exec = Number(this.opts.store.getValue(`composio:${m}:exec`) ?? 0);
    const trigger = Number(this.opts.store.getValue(`composio:${m}:trigger`) ?? 0);
    return { month: m, exec, trigger, total: exec + trigger, limit: this.limit };
  }

  async count(kind: UsageKind): Promise<void> {
    const now = (this.opts.now ?? (() => new Date()))();
    const key = `composio:${month(now)}:${kind}`;
    this.opts.store.setValue(key, String(Number(this.opts.store.getValue(key) ?? 0) + 1));
    const s = this.snapshot(now);
    const warnedKey = `composio:${s.month}:warned`;
    if (s.total < Math.ceil(this.limit * WARN_AT) || this.opts.store.getValue(warnedKey)) return;
    this.opts.store.setValue(warnedKey, now.toISOString());
    await this.opts.alert(`heads up: Peril has used about ${s.total} of Composio's ${this.limit} free calls this month (${s.exec} tool calls, ${s.trigger} mail and calendar events). I'll keep going; check the Composio dashboard if you want the exact count`).catch(() => undefined);
  }

  /** Wrap a transport so every tool execution is counted. Catalog and account reads are not tool calls. */
  wrap(transport: ComposioTransport): ComposioTransport {
    return {
      request: async (req) => {
        try {
          return await transport.request(req);
        } finally {
          // A failed execution may still be billed, so it counts too.
          if (req.method === "POST" && req.path.includes("/tools/execute/")) await this.count("exec");
        }
      },
    };
  }
}

import { describe, expect, it } from "bun:test";
import { ComposioMeter } from "../src/usage.js";

function memStore() {
  const m = new Map<string, string>();
  return { getValue: (k: string) => m.get(k), setValue: (k: string, v: string | undefined) => (v === undefined ? m.delete(k) : m.set(k, v)) };
}

describe("ComposioMeter", () => {
  it("counts tool executions, failed ones included, but not catalog reads", async () => {
    const meter = new ComposioMeter({ store: memStore(), alert: async () => undefined, now: () => new Date("2026-12-05T10:00:00Z") });
    let fail = false;
    const t = meter.wrap({ request: async () => { if (fail) throw new Error("boom"); return {}; } });
    await t.request({ method: "GET", path: "/api/v3.1/tools?toolkit_slug=gmail" });
    await t.request({ method: "POST", path: "/api/v3.1/tools/execute/GMAIL_FETCH_EMAILS", body: {} });
    fail = true;
    await expect(t.request({ method: "POST", path: "/api/v3.1/tools/execute/GMAIL_FETCH_EMAILS", body: {} })).rejects.toThrow("boom");
    expect(meter.snapshot()).toMatchObject({ month: "2026-12", exec: 2, trigger: 0, total: 2 });
  });

  it("texts once a month when tool calls and events pass 80%, and starts over next month", async () => {
    const store = memStore();
    let now = new Date("2026-12-05T10:00:00Z");
    const alerts: string[] = [];
    const meter = new ComposioMeter({ store, limit: 10, alert: async (t) => void alerts.push(t), now: () => now });
    for (let i = 0; i < 7; i++) await meter.count(i % 2 ? "trigger" : "exec");
    expect(alerts).toHaveLength(0);
    await meter.count("exec");
    await meter.count("exec");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("8 of Composio's 10");
    now = new Date("2027-01-01T00:00:00Z");
    expect(meter.snapshot().total).toBe(0);
    for (let i = 0; i < 8; i++) await meter.count("trigger");
    expect(alerts).toHaveLength(2);
  });
});

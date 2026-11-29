import { describe, expect, it } from "bun:test";
import { perilTools } from "../src/peril-tools.js";

describe("alert_owner", () => {
  it("drops the before-morning deadline when outside text could have written it", async () => {
    const calls: Array<Date | undefined> = [];
    const tainted = new Set(["owner"]);
    const tools = perilTools({
      line: {} as never,
      scopes: { get: () => ({}) as never, isTainted: (k) => tainted.has(k), taint: () => undefined },
      roots: [],
      startDeepTask: () => "t",
      tasks: () => [],
      alert: async (_t, by) => (calls.push(by), "sent"),
    });
    const alert = tools.find((t) => t.spec.name === "alert_owner")!;
    const args = { text: "flight cancelled", matters_by: "2026-12-02T00:30:00Z" };
    await alert.spec.execute(args as never, { conversationKey: "owner" } as never);
    await alert.spec.execute(args as never, { conversationKey: "event:mail-1" } as never);
    tainted.clear();
    await alert.spec.execute(args as never, { conversationKey: "owner" } as never);
    expect(calls).toEqual([undefined, undefined, new Date("2026-12-02T00:30:00Z")]);
  });
});

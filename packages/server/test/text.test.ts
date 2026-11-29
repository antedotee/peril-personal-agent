import { describe, expect, it } from "bun:test";
import { cleanReply } from "../src/text.js";

describe("cleanReply", () => {
  it("drops a NOTHING that Kiro appended to a sentence", () => {
    expect(cleanReply("Applying the plan now.NOTHING").bubbles).toEqual(["Applying the plan now."]);
    expect(cleanReply("Waiting on you.\n\nNOTHING").bubbles).toEqual(["Waiting on you."]);
  });

  it("stays silent on a bare NOTHING", () => {
    expect(cleanReply("  NOTHING ").silent).toBe(true);
  });
});

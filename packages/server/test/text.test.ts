import { describe, expect, it } from "bun:test";
import { cleanReply } from "../src/text.js";

describe("cleanReply", () => {
  it("drops a NOTHING that Kiro appended to a sentence", () => {
    expect(cleanReply("Applying the plan now.NOTHING").bubbles).toEqual(["Applying the plan now."]);
    expect(cleanReply("Waiting on you.\n\nNOTHING").bubbles).toEqual(["Waiting on you."]);
  });

  it("sends one message however many paragraphs and links Kiro writes", () => {
    const out = cleanReply("Three senders you never open:\n\n- Quora, 98 emails\n- Toodegrees, 74\n\nMore here\nhttps://example.com/x\n\nWant me to unsubscribe?");
    expect(out.bubbles).toEqual(["Three senders you never open:\n\n- Quora, 98 emails\n- Toodegrees, 74\n\nMore here\nhttps://example.com/x\n\nWant me to unsubscribe?"]);
  });

  it("stays silent on a bare NOTHING", () => {
    expect(cleanReply("  NOTHING ").silent).toBe(true);
  });
});

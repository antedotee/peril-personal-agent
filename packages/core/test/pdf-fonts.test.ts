import { describe, expect, it } from "bun:test";
import { renderMarkdownToPdf } from "../src/pdf.js";

describe("PDF fonts", () => {
  it("embeds Noto Sans so the rupee sign prints as itself", async () => {
    const pdf = await renderMarkdownToPdf("# Goa\n\nIt does not fit ₹25,000. The flight alone is **₹17,996**.\n\n| Item | Cost |\n| --- | --- |\n| Stay | ₹2,100 |", { title: "Goa trip" });
    const text = pdf.toString("latin1");
    expect(text).toContain("NotoSans");
    expect(text).toContain("NotoSansMono");
    expect(text).toContain("/FontFile2");
    expect(text).not.toContain("/BaseFont /Helvetica");
  });
});

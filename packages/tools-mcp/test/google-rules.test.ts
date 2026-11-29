import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { classifyAppCall } from "../src/apps.js";
import { GOOGLE_RULES, googleRuleFor } from "../src/google-rules.js";

const fixture = fs.readFileSync(path.join(import.meta.dir, "fixtures", "composio-google-slugs.txt"), "utf8").trim().split("\n");
const kits = ["gmail", "googlecalendar", "googlemeet"];

describe("google rule table", () => {
  it("has a row for every Gmail, Calendar and Meet tool in Composio's catalog", () => {
    expect(fixture.filter((slug) => !GOOGLE_RULES.has(slug))).toEqual([]);
  });

  it("refuses every Gmail tool that deletes or trashes", () => {
    const deleting = fixture.filter((s) => s.startsWith("GMAIL_") && /DELETE|TRASH|REMOVE_LABEL/.test(s) && !s.includes("UNTRASH"));
    expect(deleting.length).toBe(9);
    for (const slug of deleting) expect(classifyAppCall({ slug, arguments: {} }, kits).refuse).toContain("never deletes mail");
  });

  it("refuses a slug Composio adds that the table does not know", () => {
    expect(classifyAppCall({ slug: "GMAIL_EMPTY_TRASH", arguments: {} }, kits).refuse).toContain("not in Peril's table");
  });

  it("treats every calendar and Meet read as outside content that needs no approval", () => {
    for (const slug of ["GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_SYNC_EVENTS", "GOOGLEMEET_GET_TRANSCRIPT"]) {
      const traits = classifyAppCall({ slug, arguments: {} }, kits);
      expect(traits.taints).toBe(true);
      expect(traits.sideEffect).toBe(false);
      expect(traits.capabilities).not.toContain("plans.commit");
    }
  });

  it("lets guest-free events and Meet links through, and asks once guests are added", () => {
    expect(googleRuleFor("GOOGLECALENDAR_CREATE_EVENT", { summary: "focus" }).kind).toBe("own");
    expect(googleRuleFor("GOOGLECALENDAR_CREATE_EVENT", { summary: "coffee", attendees: ["a@b.c"] }).kind).toBe("ask");
    expect(googleRuleFor("GOOGLEMEET_CREATE_MEET", {}).kind).toBe("own");
  });

  it("finds TRASH in any spelling of the label arguments", () => {
    for (const args of [{ add_label_ids: ["TRASH"] }, { addLabelIds: "trash" }, { add_label_ids: [" Spam "] }]) {
      expect(googleRuleFor("GMAIL_ADD_LABEL_TO_EMAIL", args).kind).toBe("deny");
    }
    expect(googleRuleFor("GMAIL_ADD_LABEL_TO_EMAIL", { remove_label_ids: ["TRASH"] }).kind).toBe("own");
  });
});

/**
 * How Peril texts: short bubbles, no markdown, links on their own line. Kiro writes the
 * words; this file only cleans up what a phone would render badly and pulls out the
 * markers Peril's steering asks for.
 */

export const NOTHING = "NOTHING";
const OPEN_MARKER = /^\s*\[open:\s*(.+?)\]\s*$/im;

export interface Cleaned {
  bubbles: string[];
  openLoop: string | undefined;
  silent: boolean;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1\n$2")
    .replace(/^[ \t]*[-*][ \t]+/gm, "- ");
}

export function cleanReply(raw: string): Cleaned {
  const openMatch = raw.match(OPEN_MARKER);
  // Kiro sometimes ends a sentence with the NOTHING it was told to reply on its own.
  const body = stripMarkdown(raw.replace(OPEN_MARKER, "")).trim().replace(/\s*\bNOTHING$/, "").trim();
  if (!body || body === NOTHING) return { bubbles: [], openLoop: openMatch?.[1], silent: true };
  // One reply is one iMessage: paragraphs and links stay together, links on their own lines.
  const text = body
    .split(/\n\s*\n/)
    .map((p) => p.split("\n").map((l) => l.trimEnd()).join("\n").trim())
    .filter(Boolean)
    .join("\n\n");
  return { bubbles: [text], openLoop: openMatch?.[1], silent: false };
}

export function localTime(at: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(at);
}

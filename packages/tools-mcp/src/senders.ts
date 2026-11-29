/**
 * Who sends Kartik mail and whether he reads it, computed in code from Gmail labels.
 * A message without the UNREAD label was opened (or marked read). Kartik replying to an
 * address, or starring its mail, means he wants it whatever the open rate.
 */
import type { MessageRow } from "./mail.js";

export interface SenderStats {
  address: string;
  name: string;
  received: number;
  opened: number;
  starred: number;
  replied: boolean;
  lastAt: string;
}

export function addressOf(from: string): string {
  return (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
}

function nameOf(from: string, address: string): string {
  const name = from.replace(/<[^>]*>/, "").replace(/"/g, "").trim();
  return name && !name.includes("@") ? name : address;
}

/** One row per sender address, most mail first. `sentTo` holds every address Kartik wrote to. */
export function senderStats(rows: readonly MessageRow[], sentTo: ReadonlySet<string>): SenderStats[] {
  const by = new Map<string, SenderStats>();
  for (const r of rows) {
    const address = addressOf(r.sender);
    if (!address) continue;
    const s = by.get(address) ?? { address, name: nameOf(r.sender, address), received: 0, opened: 0, starred: 0, replied: sentTo.has(address), lastAt: "" };
    s.received++;
    if (!r.labels.includes("UNREAD")) s.opened++;
    if (r.labels.includes("STARRED")) s.starred++;
    if (r.at > s.lastAt) s.lastAt = r.at;
    by.set(address, s);
  }
  return [...by.values()].sort((a, b) => b.received - a.received || a.address.localeCompare(b.address));
}

export const JUNK_RULE = { minReceived: 4, maxOpenRate: 0.2 } as const;

/** Why a sender is not junk, or undefined when it is. */
export function keepReason(s: SenderStats, opts: { owner: string; memory: string }): string | undefined {
  if (s.address === opts.owner.toLowerCase()) return "this is Kartik's own address";
  if (s.replied) return "Kartik has written to this address";
  if (s.starred > 0) return "Kartik starred its mail";
  if (opts.memory.toLowerCase().includes(s.address)) return "this address is in memory";
  if (s.received < JUNK_RULE.minReceived) return `only ${s.received} in the period`;
  if (s.opened / s.received >= JUNK_RULE.maxOpenRate) return `Kartik opened ${Math.round((100 * s.opened) / s.received)}%`;
  return undefined;
}

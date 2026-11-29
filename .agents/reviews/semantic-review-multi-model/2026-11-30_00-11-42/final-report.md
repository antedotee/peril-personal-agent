# Final consolidated issues report — life-admin layer for Peril: Firecrawl reads, a money ledger, open loops, urgent alerts and a Sunday review (commits 4a69a05..HEAD on branch main (Peril personal agent: Firecrawl tools, Composio meter, ledger/money_scan, open loops, check-ins, urgent alerts, weekly review, to-dos, Firecrawl watchers, skill-load permission, journaling own texts, skills rewrite))

Issues are sorted from highest to lowest combined importance/confidence.

---

## 1. Untrusted email can text Kartik, including at night

**Severity: High** · *(cluster: untrusted-email trust boundary — see also #2, #3, #5, #9)*

- **User impact:** A stranger, or anyone who can forge a billing subject line, can make Kartik's phone buzz with an urgent text, including during quiet hours under the one-per-night allowance. The one mechanism reserved for "this cannot wait" becomes reachable by outside content.
- **Issue:** `alert_owner` was added to `EVENT_TOOLS` in `packages/tools-mcp/src/classify.ts`, and its traits carry no `askWhenTainted` and no `askUnlessOwnerTurn`; its `owner.relay` capability is `yes` for every tier in `packages/core/src/policy.ts`. The new money branch in `importanceOf` (`packages/server/src/events.ts`) explicitly instructs the event session to call it when something is due today or a trial turns paid within 24 hours. The full path is Gmail trigger → event session over an email body → `alert_owner` → `Conductor.alert` (`packages/server/src/conductor.ts`), which in quiet hours sends immediately when `matters_by` precedes the next wake. The night cap is a store key, not a policy gate.
- **Recommendation:** Decide deliberately whether an event session may reach the phone. If not, remove `alert_owner` from `EVENT_TOOLS`, or degrade it for tainted sessions to a quiet-hours-deferred `say` so urgency from outside text waits for the next wake. If it stays, enforce the night cap in `policy.ts` rather than in a store key, and require the alert text to name the sender and subject it came from.

## 2. Unknown-sender mail creates durable ledger rows with no owner gate

**Severity: High** · *(cluster: untrusted-email trust boundary — see also #1, #3, #9)*

- **User impact:** A forged "Invoice due today" or "Booking confirmed" email puts a line in tomorrow's morning brief and in the Sunday review, so Kartik is told about a bill, renewal or trip that does not exist, and acts on it.
- **Issue:** `ledger_add` is in the `EVENT_TOOLS` allowlist in `packages/tools-mcp/src/classify.ts` but, unlike `memory_write` and `journal_append` directly above it, carries no `askWhenTainted: true` — against that file's own comment that lasting writes shaped by outside text need owner confirmation. The money branch in `packages/server/src/events.ts` qualifies mail on subject keywords alone, with no check against a known merchant, an existing order, or a watched thread, so the ledger becomes the one lasting store outside text can write unattended.
- **Recommendation:** Either flag `ledger_add` with `askWhenTainted: true` and accept that mail-driven rows wait for a 👍, or keep the unattended write but require deterministic evidence first: a sender domain already in the ledger or memory, or an existing booking/payment row to attach to. Record whichever choice is made in `docs/decisions.md`, and mark mail-sourced rows so the brief can present them as unconfirmed.

## 3. Precomputed notes carry mail and ledger text into an untainted deep session

**Severity: High** · *(cluster: untrusted-email trust boundary — see also #1, #2)*

- **User impact:** An email subject, sender name or a ledger title that originated in mail can act as an instruction inside a clean deep session that is allowed to edit workspace files, so outside text reaches the strongest session Peril has.
- **Issue:** `briefingNotes` and `reviewNotes` (`packages/server/src/main.ts:216-241`) interpolate Gmail sender names, subjects and ledger titles into the scheduled prompt as raw strings, with no `<external>` wrapping and no taint. `ledger_list` (`packages/server/src/ledger.ts:321-335`) returns the same values unwrapped. The weekly job then starts a deep task with `tainted: false` (`packages/server/src/conductor.ts:611-615`), so provenance is lost between the tainted event session that wrote the row and the clean session that reads it back.
- **Recommendation:** Record provenance on ledger rows and on open-loop candidates when the source is mail or web. Wrap those fields as outside content on every later read, including `ledger_list` and the code-computed notes, and start the weekly review tainted whenever its notes include mail- or web-derived values.

## 4. Due reminders are consumed before the brief is delivered

**Severity: High**

- **User impact:** A subscription renewal, a bill or a passport deadline is silently never mentioned. If the morning brief errors, fails authentication, fails iMessage delivery, or the model decides to reply `NOTHING`, the item is already marked reminded for that due cycle and disappears for good.
- **Issue:** `LedgerStore.dueSoon` (`packages/server/src/ledger.ts:151-177`) runs `UPDATE ledger SET reminded = ?` while it is only building briefing text, and `briefingNotes` (`packages/server/src/main.ts:216-226`) calls it before the scheduled model turn starts. The existing test asserts the consume-on-read behaviour and never covers the failure path.
- **Recommendation:** Split selection from acknowledgement: have `dueSoon` return candidates without mutating, and stamp `reminded` only for the lines included in a brief that was successfully delivered. Any failure must leave the item eligible for the next wake.

## 5. Money subjects bypass the OTP and verification-code filter

**Severity: High** · *(cluster: untrusted-email trust boundary — see also #1, #2)*

- **User impact:** Mail carrying a one-time password or verification code, whose subject also mentions a payment or invoice, now has a 1,500-character body preview pushed into a model session and onward into prompts and logs. Credentials that the noise filter was built to keep out of model context get in.
- **Issue:** In `importanceOf` (`packages/server/src/events.ts`), the new money branch returns before `const urgent = URGENT.test(subject) && !NOISE.test(...)`, so `NOISE` (`verification code`, `one-time password`, `otp`) never runs against a subject like "Your OTP for the payment due". The existing test passes only because its fixture subject contains no money word.
- **Recommendation:** Run the `NOISE` test before the money branch, against the same `${from} ${subject}` string, and return undefined for a match. Add a regression case for a subject that matches both `NOISE` and `MONEY`.

## 6. Kiro's own web tools can stay enabled, bypassing outside-text wrapping

**Severity: High**

- **User impact:** Peril can fetch and search the web through Kiro's built-in tools, whose results are never wrapped as outside content or tainted, which reopens the exact injection path this change set out to close. Nothing reports it, and the steering file tells the model those tools are off.
- **Issue:** `deploy/sprite/setup.sh:58-74` writes the `web_fetch` and `web_search` deny rules only inside the `PERIL_COMPOSIO_GATEWAY` branch, so a Firecrawl-only install keeps them enabled even though the stated reason has nothing to do with Composio. The two capability names are also unverified: `docs/decisions.md` row 2 confirms `shell`, but no row was added for the web capabilities, so a wrong name means the deny silently does nothing. `doctor.ts` has no check for the permissions file, and the `WARN` branch for a user-managed permissions file still tells the operator to add only a shell deny rule.
- **Recommendation:** Install or verify the web denials unconditionally, keeping only the shell rule tied to the Google gateway. Confirm the capability names against a live Kiro session and record them in `docs/decisions.md`, add a `doctor` check that reads the effective permissions file and reports which denies are active, and update the `WARN` text to name every required rule.

## 7. `firecrawl_read` can forward credential-bearing URLs to a third party

**Severity: High**

- **User impact:** A password-reset, signed-download, unsubscribe or tracking link taken from Kartik's mail can be sent in full to Firecrawl, handing a live token to an outside service. In the worst case the token is single-use and is burned by the fetch.
- **Issue:** `firecrawl_read` (`packages/server/src/firecrawl.ts:93-118`) accepts any http(s) URL and forwards the complete serialized URL, including userinfo, query string and fragment. The only protection is prose in the tool description telling the model not to pass tokenized email links, and a tainted session is still allowed to call the tool. Firecrawl-backed watchers take the same path.
- **Recommendation:** Enforce the rule in code: reject URLs with userinfo, reject sensitive query keys (token, auth, key, signature, code and similar), strip fragments, and require the browser path or one owner confirmation for URLs sourced from mail. Apply the same validation when a watcher is created with `via: "firecrawl"`.

## 8. Firecrawl watchers silently fall back to the plain fetcher

**Severity: High**

- **User impact:** A fare or price watcher starts reading a JavaScript-free version of the page after a restart without the Firecrawl key. Best case it matches nothing and quietly fails; worse case the extract regex matches a different number and Kartik gets a text saying a fare dropped when it did not.
- **Issue:** `WatcherStore.create` refuses a `via: "firecrawl"` spec when the integration is absent, but `fetcherFor` (`packages/server/src/watchers.ts:127-142,173-184`) falls back to `this.opts.fetcher ?? publicFetcher` whenever the Firecrawl fetcher is missing, so an already-saved watcher changes semantics with no signal.
- **Recommendation:** Treat the renderer as part of the saved watcher contract. When a `via: "firecrawl"` watcher runs without Firecrawl, fail the check visibly, retain the last known value instead of comparing against a degraded read, and surface the reason once rather than counting it as a content change.

## 9. Guest-free calendar holds land from untrusted mail

**Severity: Medium** · *(cluster: untrusted-email trust boundary — see also #1, #2)*

- **User impact:** A spoofed "booking confirmed" email plants a hold on Kartik's calendar that he has to notice and delete, and that the brief and overlap checks then treat as a real commitment.
- **Issue:** `calendar_book` was added to `EVENT_TOOLS` in `packages/tools-mcp/src/classify.ts`. `calendarRow` asks for approval only when `guests.length > 0`, so a guest-free hold from an event session runs immediately with no 👍. Invites cannot be sent, which bounds the damage, but the write is still unattended and matches no known booking.
- **Recommendation:** If the unattended hold is the intended trade-off for putting confirmed trips on the calendar, record it in `docs/decisions.md` and tag mail-created events in their description so they are identifiable. Otherwise require owner approval for event-session bookings, or create them on a separate "unconfirmed" calendar.

## 10. Bills from senders Peril already knows get no ledger instruction

**Severity: Medium**

- **User impact:** The bills that matter most are the ones never recorded. Mail from the landlord, the accountant or anyone else Kartik told Peril about arrives with no instruction to record it, book the hold, or alert, so it is missing from the brief, the renewal list and the Sunday review.
- **Issue:** The money branch in `importanceOf` (`packages/server/src/events.ts:46-50`) is gated on `!known`, so it fires only for senders absent from `MEMORY.md`; known senders take the older path, which carries no money instruction.
- **Recommendation:** Apply the money instruction on the known-sender path too. If the `!known` guard exists to limit model sessions, invert the reasoning: known senders are the safer case for the unattended `ledger_add`, so gate the stricter actions (`alert_owner`, `calendar_book`) rather than the recording.

## 11. Firecrawl has no budget guard and no low-credit warning

**Severity: Medium**

- **User impact:** Firecrawl credits run out mid-task with no warning. The first sign is the model being told the month's free credits are exhausted while researching, or watchers failing repeatedly, so fare and price monitoring stops without Kartik knowing it stopped.
- **Issue:** `packages/server/src/firecrawl.ts` counts nothing. `firecrawl_search` costs 2 credits per 10 results (plus 1 per page with `read: true`), `firecrawl_read` 1 credit (5 with a prompt), and a `via: "firecrawl"` watcher 1 credit per check at a 120-minute floor, so three fare watchers alone can consume a 1,000-credit month before any model search. The same range added `ComposioMeter` (`packages/server/src/usage.ts`) with an 80% warning text for exactly this problem, and the `firecrawlCredits` call that `doctor.ts` already makes is free.
- **Recommendation:** Meter Firecrawl the way Composio is metered, or run the existing free credit check on a schedule and send the owner a text at a threshold. Either way, let the model see the remaining budget so it can choose the plain fetcher for simple pages.

## 12. Built-in schedules do not reconcile after the first seed

**Severity: Medium**

- **User impact:** Anyone who moved the morning brief to a different time keeps the old prompt forever, which knows nothing about the ledger or the waiting list, while the new code-computed notes are still appended to it. Separately, changing `PERIL_WEEKLY_REVIEW_CRON` after the first run has no effect, contradicting the README.
- **Issue:** The seeding loop in `packages/server/src/main.ts:267-275` recreates a job only when `existing.prompt !== seed.prompt && existing.cron === seed.cron`. A job whose cron was changed (the documented way to move the brief is delete plus create under the same name) never gets a prompt refresh, and a changed configured cron is never adopted.
- **Recommendation:** Reconcile managed jobs by name: refresh the prompt whenever it differs, and keep the user's cron if it was customised through the schedule tools. If operator edits should win instead, persist an explicit "customised" marker on the row, adopt cron changes for unmarked jobs, and document that ownership rule in the README.

## 13. One-off ledger items with the same merchant and date overwrite each other

**Severity: Medium** · *(cluster: ledger identity and handover to-dos — see also #14)*

- **User impact:** Two Amazon orders on the same day, two bookings with the same airline, or two unfinished checkouts on the same site collapse into one row, so one of them is never mentioned again.
- **Issue:** `LedgerStore.upsert` (`packages/server/src/ledger.ts:109-124`) includes the normalized title in identity for recurring rows, but matches one-off rows on kind, merchant and due date only. The screen-return hook (`packages/server/src/main.ts:111-117`) makes the collision likely, since it records every unfinished handover as a `todo` due tomorrow keyed by the page host.
- **Recommendation:** Add the normalized title plus a stable source identifier to one-off identity, or accept an explicit dedupe key from the caller. Gmail message IDs, order numbers, booking references and handover tokens all distinguish a retry from separate work.

## 14. Declining a screen handover creates a dated chore

**Severity: Medium** · *(cluster: ledger identity and handover to-dos — see also #13)*

- **User impact:** Kartik looks at a checkout, decides not to buy, and is reminded about it in tomorrow's brief and chased again by the Sunday review a week later. Deciding "no" produces a to-do.
- **Issue:** The handover hook in `packages/server/src/main.ts:111-117` treats every outcome other than `done` alike, writing `Finish: ${h.reason}` as a `todo` due tomorrow with the note "the screen handover was not finished". A deliberate cancel is indistinguishable from a timeout or a drop-off, even though the outcome value is available.
- **Recommendation:** Branch on the outcome: create the to-do only for a timeout or an abandoned session, and record nothing (or a closed row) for an explicit cancel.

## 15. Only the most recent urgent alert is chased

**Severity: Medium**

- **User impact:** When two urgent things land within half an hour, the first one is never followed up. The tool whose whole purpose is "this cannot wait" drops the earlier item exactly when there is more than one.
- **Issue:** `Conductor.alert` (`packages/server/src/conductor.ts`) stores the pending alert in a single store key, `urgent:pending`, with `store.setValue(URGENT_KEY, JSON.stringify({ text, at }))`, so a second alert inside the 30-minute window overwrites the first before its chase fires.
- **Recommendation:** Keep a list of pending alerts keyed by id, chase each on its own 30-minute timer, and clear only the entries the owner's reply plausibly answers.

## 16. Check-in measurement is inflated and deferred texts go unrecorded

**Severity: Medium**

- **User impact:** The nightly and Sunday reviews tune how often Peril texts first using a response rate that reads higher than reality, so Peril concludes its nudges are welcome when they are not. Overnight proactive messages are invisible to both the rate and the journal, and ordinary replies such as "no" or "not useful" are never kept.
- **Issue:** In `packages/server/src/conductor.ts`, `say(..., "initiative")` counts a check-in and journals the text only on the path that sends immediately (`:437-451`); a quiet-hours message returns after `store.defer` and is later delivered by `onTick` through the raw `this.text(d.text)` (`:545-563`), counting and journaling nothing. `alert()` counts itself as a check-in, and the Composio quota notice also goes out through `say(..., "initiative")`, so interrupts and system notices are folded into a number meant to measure ordinary nudges. `replied()` (`:163-190`) fires on any inbound, including a 👍 tapback on an unrelated approval, while only approval verdicts are journaled (`:222-225`).
- **Recommendation:** Count and journal a proactive message at actual delivery, including the deferred path. Exclude urgent alerts and system notices from the check-in rate, or track them in a separate bucket. Correlate `replied()` with an open check-in rather than any inbound, and journal that short answer so the nightly review can learn from it.

## 17. Open-loops detection fails open at its mail window edges

**Severity: Medium**

- **User impact:** Kartik is told someone is still waiting on a reply he already sent. Threads he answered months ago, or whose reply falls outside the fetched rows, resurface as loose ends in the brief and as evidence of dropped threads in the Sunday review.
- **Issue:** `waitingOnKartik` (`packages/server/src/loops.ts`) decides "no reply from Kartik" from two bounded queries: 100 inbox rows from the last 7 days and 500 sent rows from the last 180 days. Anything outside those bounds reads as unanswered. The brief hedges with "check before mentioning", but the weekly review passes `days = 14` against the same 180-day sent window and treats the list as fact.
- **Recommendation:** Verify the surviving candidates per thread with a targeted lookup on the thread id, rather than inferring from a paged sent list, or carry a confidence flag through to the Sunday review so it stops treating the list as evidence.

## 18. A January renewal mailed in December is dropped

**Severity: Medium** · *(cluster: date extraction — see also #19, #20)*

- **User impact:** The renewals that most need a reminder, the ones announced just before a year boundary, are the ones silently discarded. A December email about a 3 January charge produces nothing.
- **Issue:** `datesIn` (`packages/server/src/ledger.ts`) defaults an undated month/day to the current year, so "Your plan renews on 3 Jan" read in December 2026 yields `2026-01-03`, eleven months in the past, which `analyzeMoneyMail` then removes with its `daysBetween(today, d) >= -7` filter.
- **Recommendation:** When a parsed date with no explicit year falls more than a few days in the past, roll it forward to the next year before the staleness filter runs.

## 19. Month-end due dates drift earlier every cycle

**Severity: Medium** · *(cluster: date extraction — see also #18, #20)*

- **User impact:** A bill due on the 31st permanently becomes a bill due on the 28th, so the reminder arrives three days early every month and eventually describes the wrong billing date.
- **Issue:** `addEvery` (`packages/server/src/ledger.ts`) clamps a month-end overflow to the target month's last day, which is correct for one roll but then becomes the new anchor: 31 Jan → 28 Feb → 28 Mar.
- **Recommendation:** Store the intended anchor day on the row and compute each next due date from the anchor rather than from the previous clamped value.

## 20. An unanchored `on` turns any trailing date into a due date

**Severity: Medium** · *(cluster: date extraction — see also #18, #19)*

- **User impact:** Order confirmations and shipping mail are recorded with invented due dates, so the brief announces a payment deadline that does not exist.
- **Issue:** The `on` alternative at the end of `DUE_WORDS` in `packages/server/src/ledger.ts` has no word boundary, so it matches the tail of any word ending in "on". "Your Amazon 14 Dec order shipped" yields `2026-12-14` as a due date.
- **Recommendation:** Anchor the alternatives with `\b` and add a regression case for a subject containing a merchant name ending in "on" followed by a date.

## 21. No regression tests at the new seams

**Severity: Medium**

- **User impact:** The risky boundaries are exactly the ones the green suite does not constrain, so these failures can return unnoticed in the next change.
- **Issue:** The 494 passing tests cover the new modules well (ledger rolls, cadence detection, open-loop heuristics, usage counting, urgent retry, Firecrawl error mapping and key redaction) but not the seams where `packages/server/src/main.ts` wires them together. Nothing covers: the `main.ts` wiring of `briefingNotes`/`nightlyNotes`/the metered transport, mail or ledger text reaching a scheduled prompt, an unknown-sender durable write through the guard, a delivery failure after `dueSoon`, two same-day one-off rows, the money branch against `NOISE`, `money_scan` pagination, a saved Firecrawl watcher running without Firecrawl, a deferred initiative delivered after quiet hours, the seed-schedule migration with a changed cron, the handover-to-to-do path, and `ledger_list`'s total over a mixed-currency ledger.
- **Recommendation:** Add a focused regression test alongside each fix above, so the test lands with the behaviour it pins rather than as a separate pass.

## 22. Skill loading depends on an unverified title string and fails silently

**Severity: Medium**

- **User impact:** If the title string is wrong, every playbook stops loading again and Peril quietly reverts to generic behaviour, with a stderr line as the only evidence. This is the same bug the change is fixing.
- **Issue:** `isSkillLoad` in `packages/brain/src/permissions.ts` matches `/^Load skill: [A-Za-z0-9_-]{1,64}$/` against Kiro's permission request title, and `docs/decisions.md` row 9 still records that exact string as unverified. The refusal diagnostic added in `packages/brain/src/brain.ts` goes to stderr only, not the audit log, so there is nothing to grep afterwards. The allow also trusts the workspace: skills live in `$WORKSPACE/.kiro/skills`, and a non-tainted deep session may `edit`, so anything able to write there turns the load into self-authored instructions.
- **Recommendation:** Confirm the title string from a live session and close row 9. Send the refusal diagnostic to the audit log, not just stderr, and add a `doctor` check that a known skill still loads. Audit what else can write under `.kiro/skills` and deny writes there from model sessions.

## 23. "Already in ledger" matches by substring

**Severity: Medium**

- **User impact:** A real subscription goes unrecorded because `money_scan` claims it is already tracked, so it never appears in the subscription list or the renewal reminders.
- **Issue:** In `packages/server/src/ledger.ts`, the tracked marker is `[...known].some((m) => m.length >= 3 && s.sender.toLowerCase().includes(m))`, so a short merchant name ("jio", "tat") matches unrelated senders, and the skill instructs the model to skip anything marked.
- **Recommendation:** Match on the sender's domain, or on a normalized merchant key stored on the row, instead of a substring of the raw sender string.

## 24. The monthly subscription total overstates and silently omits rows

**Severity: Low**

- **User impact:** The figure Kartik uses to judge his spending is wrong in both directions: a subscription with no cadence is billed as monthly in the total, and anything not in rupees is dropped without a word.
- **Issue:** `ledger_list` (`packages/server/src/ledger.ts:321-335`) ends its cadence chain with `: i.amount!`, treating a missing `every` as a full monthly charge, and filters non-INR rows out of the sum with no mention in the output.
- **Recommendation:** Exclude rows with no cadence from the total and say how many were excluded, and list non-INR rows separately rather than dropping them.

## 25. `money_scan` can spend twice the Gmail calls it advertises

**Severity: Low**

- **User impact:** A scan consumes more of the metered Composio call budget than its own description promises, bringing the quota warning forward.
- **Issue:** The `money_scan` description in `packages/server/src/ledger.ts` says one Gmail call per 500 messages, but the pagination loop runs while `rows.length < MAX_SCAN * 2`, so up to two calls are made, now counted against the 10,000-call budget that `packages/server/src/usage.ts` tracks.
- **Recommendation:** Either cap the loop at the advertised single page or correct the description, and have the tool report how many calls it used.

## 26. The promotions label field on the trigger payload is unverified

**Severity: Low**

- **User impact:** Marketing mail with a money word in the subject wakes a model session and can land in the ledger as a bill, so the brief mentions promotions as if they were charges.
- **Issue:** The money branch in `packages/server/src/events.ts` reads `d.label_ids ?? d.labelIds` from the Gmail trigger payload. Elsewhere the codebase uses `labelIds` for message shapes, but the trigger payload field is not verified anywhere; with neither key present `labels` is `[]` and the `PROMO` subject regex is the only filter left.
- **Recommendation:** Log one live trigger payload, confirm the field name, and record it in `docs/decisions.md`. Add a test with the real payload shape.

## 27. Doctor reports a failure for an optional integration

**Severity: Low**

- **User impact:** A working install without Firecrawl shows a non-`ok` line, so the operator chases a problem that does not exist, against a README that calls Firecrawl optional and says every line should start with `ok`.
- **Issue:** The Firecrawl check in `packages/server/src/doctor.ts` returns `ok: false` when no key is present, rather than reporting a skip.
- **Recommendation:** Report a skip when the key is absent and keep the failure for a key that is present but rejected, or change the README to describe the expected non-`ok` line.

## 28. The spend policy is still enforced but documented nowhere

**Severity: Low**

- **User impact:** If any call does trip the spend gate, the model meets a refusal that no skill explains, so it has no way to recover or tell Kartik why.
- **Issue:** The skills rewrite removed every mention of `perActionUsd`, `askAbove` and `neverWithoutAsk: ["flights", "hotels"]` from `skills/purchases/SKILL.md` and `skills/travel/SKILL.md`, while `packages/core/src/policy.ts` still defines and enforces them.
- **Recommendation:** Confirm the gate is unreachable now that every payment goes through the handover, and delete it; otherwise restore one line in the affected skills describing what it refuses and what to do instead.

## 29. Code-side journaling bypasses the tainted-session gate

**Severity: Low**

- **User impact:** Model-authored text that outside content may have shaped reaches the journal without the 👍 the equivalent tool requires, and the journal feeds the nightly memory review.
- **Issue:** `afterVerdict` journals every approval summary and `say` journals Peril's own proactive texts (`packages/server/src/conductor.ts`), both bypassing the `askWhenTainted: true` that the `journal_append` tool carries in `packages/tools-mcp/src/classify.ts`. The memory proposal still requires a 👍 before anything durable is written, so this narrows a defence rather than removing one.
- **Recommendation:** Mark code-journaled entries with their source so the nightly review can weigh them differently, and keep the summaries short enough that they cannot carry instructions.

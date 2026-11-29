# Proactive life-admin workflows with Firecrawl, a ledger, and scheduled reviews

## Summary

This change turns Peril from a mostly reactive assistant into a life-admin loop: Firecrawl supplies rendered travel and shopping data, Gmail events feed a durable ledger, and scheduled briefings surface bills, bookings, unanswered mail, stalled to-dos, and weekly suggestions. The implementation keeps most recurring work in code and reserves model calls for judgment, while adding urgent alerts, check-in measurement, and automatic journaling of proactive texts. The new tests cover the main happy paths, and the full suite and TypeScript check pass. Shipping should wait because outside email can cross into a clean deep session, unknown senders can cause durable calendar and ledger writes, and reminders can be consumed without reaching Kartik.

**Watch for:** **confirmed** outside-content laundering into the clean weekly-review session; **confirmed** durable writes from unverified billing mail; **confirmed** due reminders marked complete before delivery.

**Verdict**: NEEDS_CHANGES

## High-level view

Firecrawl is exposed through two tainting read tools and an optional watcher renderer. The returned page text is wrapped as outside content, but **confirmed** saved Firecrawl watchers silently downgrade to plain fetch when the integration disappears, **likely** credential-bearing links can be forwarded to Firecrawl, and **confirmed** Kiro's unwrapped web tools remain enabled when the Composio-gated permissions rewrite does not run.

The ledger provides one place for subscriptions, bills, bookings, occasions, orders, and to-dos, with code-generated briefing lines and mail-based candidate discovery. Its lifecycle has two **confirmed** data-integrity problems: reminders are acknowledged before a briefing is delivered, and unrelated one-off items from the same merchant on the same day overwrite each other.

Gmail money events now wake a restricted event session that can add ledger entries, create guest-free calendar holds, and alert Kartik. The event body itself is wrapped, but **confirmed** unknown senders are eligible for those durable actions based only on subject keywords, and the resulting ledger and waiting-thread text is later inserted into scheduled prompts without outside-content provenance.

The proactive loop measures initiated texts, retries urgent alerts, runs a deep weekly review, and journals approval decisions. The feedback mechanism is **confirmed** incomplete because quiet-hour deferred texts bypass the measurement and journal path, while ordinary free-text answers are counted but not recorded for the nightly review; the new weekly cron is also **confirmed** unable to adopt a changed environment value after its first seed.

<details>
<summary>Issues (10)</summary>

1. **Clean-session prompt injection — confirmed** — Gmail and ledger strings are interpolated into scheduled notes, then the weekly review is explicitly started untainted. Preserve outside-content provenance, wrap later reads, and taint scheduled tasks that consume it.
2. **Unknown-sender durable writes — confirmed** — A keyword-matched billing or booking email can lead an event session to write the ledger, add a calendar hold, or alert Kartik without trusted context. Require deterministic sender/order evidence or one owner approval.
3. **Reminder acknowledged before delivery — confirmed** — `dueSoon` marks an item reminded before the model or iMessage succeeds. Acknowledge only after the reminder is included in a delivered briefing.
4. **One-off ledger collisions — confirmed** — Distinct items with the same kind, merchant, and due date overwrite each other. Include title and a stable source or explicit dedupe key in one-off identity.
5. **Watcher renderer downgrade — confirmed** — A saved Firecrawl watcher silently uses plain fetch when Firecrawl is unavailable. Fail visibly and retain its last value instead.
6. **Credential-bearing URL disclosure — likely** — `firecrawl_read` and Firecrawl watchers can forward full signed or tokenized URLs to a third party. Reject credential-like URLs and route private links through the browser.
7. **Conditional web-tool denial — confirmed** — Kiro's unwrapped web tools are denied only when the Composio setup branch rewrites permissions. Enforce those denials independently and update the user-managed-file warning.
8. **Incomplete proactive feedback — confirmed** — Deferred initiative messages are neither measured nor journaled, and ordinary owner replies are counted without preserving the feedback for nightly learning. Record metadata on actual delivery and journal only the correlated answer.
9. **Weekly cron does not reconcile — confirmed** — Changing `PERIL_WEEKLY_REVIEW_CRON` after the schedule is seeded has no effect. Reconcile managed schedules on cron changes or define operator customization ownership.
10. **Boundary regression coverage — confirmed** — The passing suite omits the trust, delivery-failure, collision, restart, and deferred-feedback cases above. Add focused regression tests with the fixes.

</details>

<details><summary>Details</summary>

### Weekly review launders outside text into a clean deep session

`briefingNotes` and `reviewNotes` interpolate Gmail sender names and subjects directly, while ledger titles and notes can originate in a tainted mail event; `ledger_list` returns those values without wrapping or tainting (`packages/server/src/main.ts:216-241`, `packages/server/src/ledger.ts:321-335`). The weekly job appends the notes to its instruction and explicitly starts a clean deep task with `tainted: false` (`packages/server/src/conductor.ts:611-615`).

This is a **confirmed** prompt-injection boundary bypass: an email subject or persisted ledger title can become an instruction in a deep session that may edit workspace files. Preserve provenance when outside text enters the ledger and precomputed notes, wrap it on every later read, and mark scheduled tasks tainted when their inputs include mail- or web-derived data.

```text
Gmail sender / subject / preview
        │ wrapped + tainted
        ▼
 event session ──ledger_add──► durable ledger row
        │                         │
        └──waitingOnKartik────────┤ raw string interpolation
                                  ▼
                       [worked out in code: ...]
                                  │ tainted: false
                                  ▼
                         clean deep session
```

### Unknown billing mail can create trusted state

Any non-promotional message from an unknown sender whose subject matches `MONEY` receives instructions to call `ledger_add`, `calendar_book`, and possibly `alert_owner` (`packages/server/src/events.ts:46-50,82-84`). Those tools were added to the event-session allowlist, but `ledger_add` does not use the `askWhenTainted` rule applied to other lasting writes, and a guest-free `calendar_book` runs without owner approval (`packages/tools-mcp/src/classify.ts:13-37`).

This is a **confirmed** trust-policy gap. A forged “Booking confirmed” or “Invoice due today” email can lead the model to create a durable row, put a hold on Kartik's calendar, or issue an urgent text without matching a known merchant, an existing order, or a watched thread. Require deterministic evidence such as a trusted sender/domain plus existing booking or payment context, or route unknown-sender writes through one owner approval.

### Ledger reminders are consumed before the brief is delivered

`LedgerStore.dueSoon` writes the due date into `reminded` while it is only constructing briefing text (`packages/server/src/ledger.ts:151-177`). `briefingNotes` calls it before the scheduled model turn starts (`packages/server/src/main.ts:216-226`). This is **confirmed** to suppress a reminder for the rest of that due cycle if Kiro needs authentication, the model fails, iMessage delivery fails, or the model replies `NOTHING`.

Split reminder selection from acknowledgement: return candidate IDs without mutation, then mark only the lines included in a successfully delivered briefing. Failures must leave the item eligible for retry.

### Ledger identity collapses unrelated one-off items

Recurring entries include the normalized title in their identity, but one-off entries match only on kind, merchant, and due date (`packages/server/src/ledger.ts:109-124`). This is **confirmed** to overwrite distinct same-day objects such as two Amazon orders, two IndiGo bookings, or two unfinished browser handovers on the same host. The screen-return hook makes that collision likely by recording every unfinished handover as a `todo` due tomorrow with the page host as merchant (`packages/server/src/main.ts:111-117`).

Use title plus a stable source identifier for one-off deduplication, or require an explicit dedupe key. Message IDs, order numbers, booking references, and handover tokens distinguish retries from separate work.

### Firecrawl watchers silently change renderer

Creation rejects `via: "firecrawl"` when the integration is absent, but execution chooses the plain public fetcher whenever the Firecrawl fetcher is unavailable (`packages/server/src/watchers.ts:127-142,173-184`). This is **confirmed** to change an existing watcher's semantics after a restart with a missing key. A JavaScript fare page can then produce a loading shell, a bot page, or a different value and trigger a false price alert.

Treat the explicit renderer as part of the saved contract. A Firecrawl watcher should fail visibly and retain its last value when Firecrawl is unavailable.

### Firecrawl can receive credential-bearing URLs

`firecrawl_read` accepts every HTTP or HTTPS URL and forwards the complete serialized URL to Firecrawl (`packages/server/src/firecrawl.ts:93-118`). The tool description says not to pass email links containing tokens, but a tainted session is still allowed to call the tool. This is a **likely** disclosure path for password-reset, tracking, unsubscribe, or signed-download query tokens to a third party.

Enforce the rule in code: reject userinfo and sensitive query keys, strip fragments, and require a browser path or confirmation for URLs sourced from private mail. Apply the same validation to Firecrawl-backed watchers.

### Kiro web denial depends on an unrelated integration

The setup script denies Kiro's built-in `web_fetch` and `web_search` only inside the `PERIL_COMPOSIO_GATEWAY` branch, even though the stated reason is that those tools bypass Peril's outside-text wrapping (`deploy/sprite/setup.sh:58-74`). This is **confirmed** to leave the bypass available when Firecrawl is used without Composio. It also leaves user-managed permission files unchanged and tells the operator only to add a shell denial, not the two web denials.

Install or verify the web-tool denials independently of Composio, and make the warning name every required rule. Keep only the shell denial conditional on the Google gateway.

### Proactive feedback records counts, not the feedback needed to learn

Immediate initiative messages call `checkins.sent` and append the sent text to the journal, but quiet-hour initiatives return after `store.defer`; the later deferred-delivery path calls `text` directly (`packages/server/src/conductor.ts:437-451,545-563`). This is **confirmed** to omit deferred proactive messages from both the weekly response rate and the journal.

Inbound owner activity calls `checkins.replied`, but only approval verdicts append what Kartik decided (`packages/server/src/conductor.ts:163-190,222-225`). This is **confirmed** to leave ordinary replies such as “no”, “not useful”, or a correction out of the nightly review after the chat session is forgotten. Record proactive metadata at actual delivery, and journal a short, correlated owner answer when an open check-in is answered; do not copy unrelated inbound messages.

### Weekly-review time cannot change after first seed

The new `PERIL_WEEKLY_REVIEW_CRON` value is used only when no schedule exists. The seeding loop recreates a job when its prompt changes and its cron is unchanged, but does nothing when the cron differs (`packages/server/src/main.ts:267-275`). This is **confirmed** to contradict the README instruction that changing the environment value moves the Sunday review.

Reconcile built-in jobs when their managed prompt or configured cron changes. If later schedule-tool edits should win instead, persist an operator-customized marker and document that ownership.

### Boundary failures are not covered by the passing suite

The suite passes 494 tests, and `tsc --noEmit` also passes. The new tests cover Firecrawl result wrapping and errors, ledger cadence and happy-path reminders, open-loop heuristics, usage counting, urgent retry, and weekly deep-task dispatch.

The missing coverage is **confirmed** around the failure modes above: no test carries malicious mail or ledger text into a scheduled prompt, exercises an unknown-sender durable write through the guard, fails delivery after `dueSoon`, stores two same-day one-off items, runs a saved Firecrawl watcher without Firecrawl, delivers an initiative after quiet hours, or restarts with a changed weekly cron. Add those regression tests with the fixes; the current green suite does not constrain the risky boundaries.

</details>

<details>
<summary>File map</summary>

- `README.md` — documents Firecrawl setup, the ledger, weekly review, and onboarding.
- `deploy/sprite/peril.env.example` — adds the weekly-review cron setting.
- `deploy/sprite/setup.sh` — denies Kiro's built-in web tools in managed permissions.
- `docs/decisions.md` — records verified proactive texting and Sprite wake behavior, plus Composio measurement.
- `packages/brain/src/brain.ts` — recognizes skill-load permission requests and logs refusals.
- `packages/brain/src/permissions.ts` — allows exact Peril skill-load titles in every session.
- `packages/brain/test/brain.test.ts` — tests skill-load title matching and permissions.
- `packages/server/src/conductor.ts` — adds urgent alerts, check-in tracking, proactive journaling, briefing notes, and weekly deep tasks.
- `packages/server/src/doctor.ts` — reports Composio usage and Firecrawl credits.
- `packages/server/src/env.ts` — loads the Firecrawl secret and weekly cron.
- `packages/server/src/events.ts` — classifies money and booking mail and supplies event instructions.
- `packages/server/src/firecrawl.ts` — implements Firecrawl search, page reads, watcher fetching, and credit checks.
- `packages/server/src/ledger.ts` — adds durable life-admin items, due reminders, and Gmail money scanning.
- `packages/server/src/loops.ts` — finds unanswered mail and measures proactive check-ins.
- `packages/server/src/main.ts` — wires the new tools, stores, scheduled jobs, notes, and webhook metering.
- `packages/server/src/peril-tools.ts` — exposes urgent owner alerts to the model.
- `packages/server/src/usage.ts` — counts Composio executions and trigger events.
- `packages/server/src/watchers.ts` — adds Firecrawl-backed watcher specs and a two-hour minimum.
- `packages/server/test/conductor.test.ts` — covers urgent retry, quiet hours, weekly dispatch, and proactive journaling.
- `packages/server/test/events-watchers.test.ts` — covers money-event classification and Firecrawl watcher creation.
- `packages/server/test/firecrawl.test.ts` — covers Firecrawl request shapes, tainting, errors, and credits.
- `packages/server/test/ledger-loops.test.ts` — covers ledger behavior, money extraction, unanswered mail, and check-ins.
- `packages/server/test/usage.test.ts` — covers Composio counting and monthly warnings.
- `packages/tools-mcp/src/classify.ts` — permits selected event tools and taints Firecrawl and money scans.
- `packages/tools-mcp/src/mail.ts` — exposes a bounded message preview to mail consumers.
- `skills/appointments/SKILL.md` — adds appointment research and booking guidance.
- `skills/daily-brief/SKILL.md` — rewrites the briefing around runtime-computed needs.
- `skills/dining/SKILL.md` — updates dining research and booking behavior.
- `skills/email-triage/SKILL.md` — aligns email cleanup and cancellation guidance with the new tools.
- `skills/files/SKILL.md` — narrows file creation to the supported PDF, attachment, and deep-task paths.
- `skills/gifts-and-occasions/SKILL.md` — adds occasion tracking and gift planning.
- `skills/groceries/SKILL.md` — adds recurring grocery-list and cart handover behavior.
- `skills/money/SKILL.md` — adds subscription discovery, comparison, cancellation, and dispute flows.
- `skills/monitoring/SKILL.md` — adds watcher and scheduled-topic guidance.
- `skills/onboarding/SKILL.md` — seeds memory and the ledger from existing apps.
- `skills/purchases/SKILL.md` — switches comparison to Firecrawl and records orders in the ledger.
- `skills/reminders-and-watchers/SKILL.md` — documents Firecrawl rendering and ledger to-dos.
- `skills/research/SKILL.md` — adds Firecrawl fallback and iMessage PDF delivery.
- `skills/scheduling/SKILL.md` — removes redundant manual journaling.
- `skills/tickets-and-events/SKILL.md` — adds ticket discovery, watching, booking, and calendar recording.
- `skills/travel/SKILL.md` — adds Firecrawl fare validation, calendar checks, booking handover, and post-booking records.
- `skills/weekly-review/SKILL.md` — defines the Sunday waste, renewal, and loose-end review.
- `steering/peril.md` — exposes the new tools and proactive operating rules to Peril.

Full diff: `git diff 4a69a05..HEAD`

</details>

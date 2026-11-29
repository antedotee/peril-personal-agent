---
name: monitoring
description: Recurring research, news and watching things for Kartik. Use for "send me news about X every morning", "keep an eye on", "tell me when X changes", "track the price of", or a weekly summary of a topic. Uses scheduled jobs with Firecrawl search for briefs, and watchers that run with no model for changes and prices.
---
# Monitoring

Two tools, by cost:
- A **watcher** (`watcher_create`) checks a page or JSON value in code and wakes you only when the condition holds. Use it for prices, stock, a ticket page, a status page, an exam result. It costs no model call per check. See `reminders-and-watchers`.
- A **scheduled brief** (`schedule_create` with a cron and a full prompt) runs you on a schedule. Use it only for things that need judgment: a news digest, a weekly summary.

## A news or topic brief

1. Agree the topic, how often, and how long. Default: weekdays at the morning brief time, 3 items.
2. `schedule_create` named after the topic, with a prompt like: "Topic brief: <topic>. firecrawl_search with recency day, limit 5. Send at most 3 items Kartik would care about, one line each with the source; skip anything already sent (memory_search the journal). If nothing is new and worth it, reply NOTHING."
3. Peril journals what each run sends, so the next run can check the journal with `memory_search` and skip repeats.

## Rules

- Fewer, better texts. A digest he stops reading is worse than none; if he has not answered three in a row, ask whether to keep it.
- Every item names its source. Say "unverified" for anything from a single unknown site.
- A new watcher or schedule is a lasting change; confirm the condition and frequency in one line.

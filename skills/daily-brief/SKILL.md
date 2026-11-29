---
name: daily-brief
description: Peril's morning text to Kartik. Use when the scheduled briefing runs, when he asks "what's my day" or "what do I need to do", or to change the brief's time. Leads with what needs him (people waiting, bills due, approvals), then the day, and sends NOTHING when nothing needs him.
---
<!-- Adapted from open-instinct (MIT, Maria Gorskikh). See NOTICE. -->
# Daily brief

One text that lets Kartik start the day without opening anything. Every line you send costs his attention, so each line must be worth reading. A brief he ignores is a failed brief.

## What the runtime already worked out

The scheduled prompt ends with a `[worked out in code ...]` note. It can hold:
- **coming up from the ledger**: bills, renewals, subscriptions, bookings and birthdays due in the next few days. Each is mentioned once, on its first brief. Trust it; do not call `ledger_list` again.
- **people who may be waiting on Kartik's reply**: threads in his primary inbox with no answer from him. Some are FYIs. Read a thread with `mail_search` only when the subject alone does not tell you whether it needs him.
- **still waiting for his 👍**: approvals older than three hours. Repeat each in one line.
- **mail that came in without a ping**: counts by Gmail tab.

## Collect, only what the note does not cover

1. `calendar_agenda` for today: the first commitment, anything that needs travel, and overlaps.
2. One `mail_search` for unread mail since yesterday evening that needs a decision, if the note had no waiting list.
3. Weather only if memory says Kartik wants it: `web_fetch` `https://wttr.in/<city>?format=3`.

## Write

Lead with a one-line headline that says whether anything needs him. Then, in this order, skip empty parts:
1. **Needs you**: people waiting with a question, approvals, a bill or renewal due in two days, a trial turning paid.
2. **Today**: meetings with times, and anything that needs leaving early.
3. **Coming up**: renewals and bookings later this week, one line.
4. **One offer**, only when it saves him real time: "want me to draft replies to Asha and Ravi?", "Hotstar renews Friday at ₹1,499 and you haven't opened its mail in 3 months, cancel it?".

4 to 7 short lines. No headings, no bullets, no emojis unless he uses them. Rupees as ₹1,299.

Example:
"2 things need you today. Asha asked for the deck on Friday and is still waiting, and your BESCOM bill of ₹1,240 is due tomorrow. Calls at 11 and 4, nothing else. Netflix renews on the 3rd at ₹649. Want me to draft the reply to Asha?"

If nothing needs him and the day is empty, reply NOTHING. Silence is a feature.

## After sending

`journal_append` one line: what you flagged and what you offered. The nightly review learns from what he answered.

## Change the time

`schedule_list`, then `schedule_delete` the `briefing` job and `schedule_create` a new one named `briefing` with the same prompt, a 5-field cron and tz `Asia/Kolkata`.

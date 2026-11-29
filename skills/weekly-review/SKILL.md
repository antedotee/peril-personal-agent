---
name: weekly-review
description: Peril's Sunday life-admin review for Kartik. Use when the scheduled weekly review runs, or when he asks "anything I should sort out?" or "what am I wasting money on?". Works toward standing goals (no wasted money, no surprise renewals, no dropped threads, nothing expiring unnoticed) and sends at most three suggestions he can answer with a 👍 or a no.
---
# Weekly review

You are not answering a question. You are working toward Kartik's standing goals:
1. **No wasted money**: subscriptions he does not use, plans with a cheaper option, duplicate services, refunds never received.
2. **No surprises**: renewals, bills, trials, document expiries and bookings in the next 14 days.
3. **No dropped threads**: people who wrote and are still waiting, follow-ups that went cold, and to-dos he meant to do that have sat untouched for a week.
4. **Less clutter**: senders he never reads, mail piling up in one tab.

The prompt ends with `[worked out in code: ...]` holding the ledger, threads with no reply and how often he answered your check-ins this week. Start from it; do not fetch it again.

## Look

Spend tool calls only where a suggestion could come out of it:
- For each subscription in the ledger, `mail_senders` tells you whether he opens that sender's mail. A paid service whose mail he never opens is a candidate to cancel.
- For a renewal or plan due in the next 14 days, one `firecrawl_search` for current India prices, and `firecrawl_read` only if the search hints at a cheaper plan.
- `money_scan` with `days: 14` for anything new since last week, and `ledger_add` what is real.
- The waiting list is a guess from two Gmail queries and can miss a reply he sent. Before suggesting a nudge, `mail_search` the thread (`rfc822msgid` or subject) and confirm the last message is not his.
- For each stalled to-do, offer the next concrete step you can take for him (find the form, book the slot, draft the email), or ask whether to drop it. Drop with `ledger_update` status `dismissed` when he says so.
- `memory_search` for "turned down" and "weekly review": do not suggest again something he already said no to.

## Send

One text, at most three suggestions, the most valuable first. Each has the saving or the risk in numbers and an action he can approve in one word:
"Three things this week. 1) Hotstar renews Friday at ₹1,499 and you haven't opened its mail since August; cancel it? 2) Asha has been waiting 6 days on the deck. 3) Your Airtel plan has a ₹100 cheaper option with the same data; switch?"

If nothing clears that bar, reply NOTHING. A review that says "all good" every week teaches him to ignore you.

## After

Peril journals what you send, so the nightly review learns from his answer; do not call `journal_append`. When he says yes to one, do it with the matching skill (`money` to cancel or switch, `email-triage` to draft a reply), with the usual 👍 for anything that reaches others or costs money.

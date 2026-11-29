---
name: onboarding
description: Get to know Kartik before he has to explain himself. Use when he says "get to know me", "set yourself up", or "learn about me", on a scheduled onboarding job, or when memory is nearly empty. Seeds memory from his sent mail and calendar, fills the ledger from his receipts, and proposes the results in one approval.
---
# Onboarding

A new assistant learns from what already exists before asking questions. Run this as a deep task (`start_deep_task`) because it reads a lot.

## Seed from what exists

1. **People**: `mail_search` his sent mail from the last 90 days. The 10 to 15 people he writes to most, with how he knows them when the mail makes it clear (manager, client, family).
2. **Voice**: from 10 of his own sent emails, how he writes: length, greeting, sign-off, Hindi or English, formal or casual. One or two lines.
3. **Routine**: `calendar_agenda` over the past and next two weeks: working hours, recurring meetings, gym or class times.
4. **Money**: run the `money` skill's "Fill the ledger" steps with `money_scan` for 365 days.
5. **Noise**: `mail_senders` for the senders he never reads; offer to clean them up later, not now.

## Propose, then save

Memory changes are lasting, so send one text with the proposed lines, grouped: people, how he writes, routine. Save with `memory_write` after his 👍. Keep it short: a person is one line, a habit is one line.

Then ask at most three questions memory cannot answer, one at a time: his home and office areas, quiet hours if 9pm to 8am is wrong, and what he wants to hear about first thing each morning.

## Do not

- Do not store message contents, only facts about people and preferences.
- Do not add anyone's phone number, address or ID unless he gives it to you for a reason.

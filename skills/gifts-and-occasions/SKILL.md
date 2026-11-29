---
name: gifts-and-occasions
description: Birthdays, anniversaries and gifts for the people in Kartik's life. Use when he mentions someone's birthday or anniversary, asks for a gift idea, says "remind me before X's birthday", or when the brief says an occasion is coming up. Keeps dates in the ledger, people's tastes in memory, and orders gifts through the purchases skill.
---
# Gifts and occasions

## Remember the date

When Kartik mentions a birthday or anniversary, `ledger_add` kind `occasion`, title "<Name>'s birthday", merchant the person's name, `due` the next date, `every: "year"`. The brief mentions it a week ahead.

Google Calendar's Birthdays calendar may already hold dates from his contacts: if he asks you to pull them in, read them with `calendar_agenda` over the coming months and add each to the ledger.

## Know the person

`memory_write` one line per person when he tells you something useful: "Mom: likes gardening, Kindle reader, lives in Jaipur". Use `memory_search` before suggesting anything.

## When an occasion is coming

A week before, offer once: "Mom's birthday is on the 12th. Want gift ideas? Last year you sent flowers." Then:
1. Three ideas that fit what memory says, each with a price from `firecrawl_search` and a delivery date to the person's city.
2. On his pick, use the `purchases` skill to order it with the person's address. Payment is his, through the handover.
3. Offer a `say:` reminder on the day to call or text them.

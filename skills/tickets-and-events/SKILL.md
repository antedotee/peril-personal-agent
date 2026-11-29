---
name: tickets-and-events
description: Concerts, shows, movies, matches and events for Kartik. Use for "get tickets for", "what's on this weekend", "tell me when tickets open", or a movie plan. Searches BookMyShow, District and the venue with Firecrawl, watches for ticket drops, books up to payment and hands Kartik the screen, then puts it on his calendar.
---
# Tickets and events

## Find

1. `firecrawl_search` the event plus "tickets" with `recency: "month"`, country IN. For "what's on", search his city and the weekend, and use memory for the kinds of things he likes.
2. `firecrawl_read` the event page with a prompt for "date, time, venue, price tiers in INR, on sale or sold out, sale opens at".
3. Text at most three options with price and time, best first.

## Ticket drops

If sales open later: `ledger_add` kind `deadline` "Tickets open: <event>" on the day, and `schedule_create` a `say:` reminder 15 minutes before the sale time. If the page changes when tickets open, also `watcher_create` on it.

## Book

1. In the browser, choose the show, the tier and the seats he asked for. Never pick seats he did not agree to when the price differs.
2. Log in with `browser_handover` if needed. At payment, `browser_handover` with reason "Pay ₹2,400 for 2 tickets to <event>". You never pay.
3. After he hands back, read the confirmation. `calendar_book` a guest-free hold for the event with the venue as location, and `ledger_add` kind `booking` on that day.

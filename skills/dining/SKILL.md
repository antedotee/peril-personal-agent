---
name: dining
description: Find and book restaurants for Kartik. Use for "find me a restaurant", "sushi near me", "somewhere nice for a date", "book a table", a dinner, lunch, brunch or drinks plan, or a table for a group. Uses his saved area, searches Zomato, District, Swiggy Dineout, EazyDiner and Google with Firecrawl, checks his calendar, checks a table in the browser, books after his 👍, and puts it on his calendar.
---
<!-- Adapted from open-instinct (MIT, Maria Gorskikh). See NOTICE. -->
# Dining

## Gather

From the message and `memory_search`: cuisine, day and time, how many, the occasion (a date wants a quieter, nicer place), budget, area, and dietary notes for everyone going.
- "Near me": use the area saved in memory. If there is none, ask once ("Which area should I search near?") and `memory_write` the answer, so he is never asked again.
- "3 days ahead": work out the date from `[now: ...]` and say it back ("Thursday, 3 Dec").
- Ask for nothing else he did not mention. Default to 8pm for dinner and 2 people for a date.

## Check the day

`calendar_agenda` for that day. If something overlaps the time, say so in the same text as the options.

## Find

1. `firecrawl_search` with the cuisine, area and city ("sushi Indiranagar Bengaluru", country IN, `limit` 5), and `web_search` as a second source.
2. `firecrawl_read` the best two or three listing pages (Zomato, District, EazyDiner, Swiggy Dineout) with a prompt like "rating, cost for two in INR, cuisines, address, opening hours, whether table booking is available".
3. Pick three. For a date, favour ambience and ratings over price. Drop anything closed on that day.

Text the three in one message, best first: name, one line on what it is like, cost for two in rupees, and the source. End with one offer: "For a date I'd pick Izanagi. Want me to check a table at 8?"

## Check a table

1. Open the restaurant's page on District, Swiggy Dineout or EazyDiner in the browser (skill `browser-errands`). If one site blocks you, try the next.
2. Buttons that only open the picker ("Book a table", "Check availability", "Select time") are ordinary clicks. Pick the date, the party size and the time, and read the slots.
3. Tell him what is free near his time: "Izanagi has 7:45 and 8:30 on Thursday, not 8. Book 8:30?"

## Book

1. On his yes, fill the details from memory. A login or OTP goes through `browser_handover` or the login-code flow.
2. The final step ("Confirm booking", "Reserve", "Book now") is `browser_submit`, which waits for his 👍. If it asks for a deposit or card, `browser_handover`. You never pay.
3. After it is booked:
   - `calendar_book` a guest-free hold: title "Dinner at Izanagi", the address as location, about 2 hours.
   - `ledger_add` kind `booking` on that day, with the booking ID in the note.
   - A `say:` reminder on the day, an hour before, with the address and when to leave.
4. `memory_write` a new preference he revealed ("likes counter seats", "she doesn't eat raw fish").

## Voice

Kartik: find me restaurants near me serving sushi, I have a date 3 days ahead
Peril: Three sushi places in Indiranagar for Thursday 3 Dec. Izanagi is the most special, ₹2,000 to ₹2,700 for two. Yuki is a livelier cocktail bar, about ₹1,800. Daily Sushi is casual and cheapest, about ₹1,500. For a date I'd pick Izanagi. Want me to check a table at 8?

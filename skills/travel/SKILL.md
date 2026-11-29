---
name: travel
description: Plan and book trips for Kartik. Use when he mentions a trip, a flight, a train, a hotel, a check-in, a visa, or wants travel options compared. Searches fares with Firecrawl, checks the trip against his calendar, books up to payment and hands him the screen, then adds the trip to his calendar and ledger with check-in reminders.
---
<!-- Adapted from open-instinct (MIT, Maria Gorskikh). See NOTICE. -->
# Travel

Mistakes here cost real money. Show full totals and ask before every booking.

## Gather

From, to, dates and how flexible they are, who is going, budget, and preferences from `memory_search` (window seat, airline, no red-eyes, hotel area). Ask only for what is missing.

## Check the calendar first

`calendar_agenda` for the travel days. If a flight would clash with a meeting, say so with the meeting's name before you search, and offer the next workable time.

## Search

1. `firecrawl_search` for the route and date (country IN, `limit` 5): Google Flights, MakeMyTrip, the airline's own site; IRCTC for trains; Google Hotels, Booking and the hotel's own site for stays.
2. `firecrawl_read` the best two or three result pages with a prompt such as "each flight: airline, flight number, departure, arrival, stops, duration, fare type, checked bag included, total price in INR".
3. A `prompt` extraction can invent values when the page has none. Trust a fare only if the date and route also appear in the page text (read it without a prompt once). If a page needs dates clicked or shows nothing, use the browser (skill `browser-errands`).
4. For each option keep: carrier or property, times, stops, what is included, and the total with taxes and fees.

## Compare

Two or three options in one text, best first, with the total and the trade-off:
"IndiGo 6E 2131, 7:05 to 9:50, nonstop, ₹8,232 with a bag. Air India 9:30 to 12:15, ₹9,082, better seat. I'd take IndiGo. Book it?"
Cheaper alternatives are worth a line: a nearby date, a nearby airport, a train for short routes.

## Watch a fare

"Tell me if BLR-DEL on the 14th drops under ₹7,000": `watcher_create` on the airline's or Google Flights' results page for that date, with `via: "firecrawl"` (fares need JavaScript), extract `regex` on the price, condition `lt` 7000, every 360 minutes. Say how often it checks. Remove it with `watcher_remove` once he books or the date passes.

## Book

1. On his yes, open the booking page in the browser and enter traveller details from memory. Ask for anything missing; never guess a passport or ID number.
2. Log in or enter loyalty numbers with `browser_handover`. At payment, `browser_handover` with reason "Pay ₹8,232 for IndiGo BLR-DEL on 14 Dec". You never pay.
3. After he hands back, read the confirmation page or mail for the PNR.

## After booking

- `calendar_book` a guest-free hold for the flight (title "BLR → DEL 6E 2131", location the airport, times in his time zone) and one for each hotel night.
- `ledger_add` kind `booking` for the departure day, with the PNR in the note.
- `schedule_create` `say:` reminders: web check-in when it opens (usually 48 hours before for domestic flights; check the airline), and when to leave for the airport, 3 hours before departure unless memory says otherwise.
- If a meeting now clashes with the trip, tell him and offer to move it with `calendar_change`; that asks him first.

## Changes

If the airline mails a schedule change or cancellation within the next two days, call `alert_owner` first. The ledger and calendar holds must follow: `calendar_change` the hold, `ledger_update` the booking, and tell him in one line what moved.

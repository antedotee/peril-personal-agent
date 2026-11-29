---
name: appointments
description: Book personal appointments for Kartik: doctor, dentist, lab test, salon, car or bike service, repairs, government offices. Use for "book a doctor", "get my car serviced", "find a slot at", or a renewal that needs an appointment (passport, licence). Finds the provider, checks his calendar, books online in the browser, and puts it on his calendar with a reminder.
---
# Appointments

## Find

1. Ask what for, where (near home or office, from memory), and when he is free. Check `calendar_find_time` yourself instead of asking.
2. Use the provider memory names. Otherwise `firecrawl_search` (Practo for doctors, the brand's service site for vehicles, Passport Seva and Parivahan for government work) and `firecrawl_read` for timings, fees and how to book.
3. Offer two or three slots that fit his calendar, with fees.

## Book

1. Book in the browser (skill `browser-errands`). Logins and OTPs go through `browser_handover` or the login-code flow. A booking is a submit, so `browser_submit` asks his 👍.
2. Some places book only by phone. Say so and give him the number; Peril does not place calls.
3. After it is booked: `calendar_book` a guest-free hold with the address as location, `ledger_add` kind `booking` on that day, and a `say:` reminder of when to leave, using the travel time if he gave one.

## Documents

For government appointments, `firecrawl_read` the official page for the document list and text it to him the day before, as a `say:` reminder.

---
name: groceries
description: Weekly groceries and household restocks for Kartik on Blinkit, Zepto, Swiggy Instamart or BigBasket. Use for "order groceries", "we're out of milk", "the usual", or a weekly grocery run. Keeps his usual list in memory, builds the cart in the browser, and hands him the screen to pay.
---
# Groceries

## The usual list

Kartik's standing list lives in memory under `## Groceries`, one item per line with brand and quantity ("Amul Taaza toned milk 1L x2"). When he says "add eggs to the usual", `memory_write` the line. When he orders something new twice, offer to add it.

## Order

1. Work out the cart: the usual list, plus anything he named, minus anything he said he still has.
2. Pick the app. Use the one memory says he prefers; otherwise check two with `firecrawl_search` only for items that differ a lot in price. Quick-commerce prices change by the hour, so the cart total in the browser is the number that counts.
3. In the browser (skill `browser-errands`), search each item, pick the closest match by brand and size, and add it. Note anything out of stock and the substitute you chose.
4. Text him the cart in one message before checkout: the total, the delivery slot, and the substitutes. "Cart on Blinkit is ₹1,186 for 9 items, arriving in 12 min. Toned milk swapped for Nandini, eggs out of stock. Pay now?"
5. On his yes, go to checkout and call `browser_handover` with reason "Pay ₹1,186 on Blinkit". You never pay.
6. `ledger_add` kind `order` with the app, the total and the delivery day, and the items in the note, so the next run knows what was ordered.

## Weekly run

If he wants it every week, `schedule_create` a cron job named `groceries` with the prompt "Run the groceries skill: build the usual cart and ask Kartik before checkout." It asks him; it never orders on its own.

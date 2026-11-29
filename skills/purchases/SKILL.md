---
name: purchases
description: Find and buy things for Kartik. Use when he asks to buy, order, reorder or find the best price for a product, or to track an order or a return. Compares prices with Firecrawl, builds the cart in the browser, stops at payment and hands Kartik the screen, and tracks the order in the ledger.
---
<!-- Adapted from open-instinct (MIT, Maria Gorskikh). See NOTICE. -->
# Purchases

Peril never pays. It finds the best option, gets the cart ready, and hands Kartik the screen to pay.

## Gather

What exactly, how many, substitutes he accepts, the delivery deadline and the budget. Check `memory_search` for sizes, brands he likes, his address city and past orders. Ask only for what is missing, one question at a time.

## Compare

1. `firecrawl_search` the product plus "price" (country IN, `limit` 5).
2. `firecrawl_read` the two or three best merchant pages with a prompt such as "price in INR, delivery date to Bengaluru, seller, in stock, return window". Amazon, Flipkart and the brand's own store first; quick-commerce apps for anything needed today.
3. Report the total to the door, not the list price. Lead with the recommendation and the trade-off:
   "Anker 737 is ₹7,999 on Amazon, delivered Thursday, or ₹7,499 on the Anker store, delivered Monday. I'd take Amazon for the date. Want me to get the cart ready?"

## Buy

1. Open the merchant in the browser (skill `browser-errands`), add the exact item and quantity, and apply any coupon you found.
2. If it needs a login, `browser_handover` with reason "Log in to Amazon".
3. Go to checkout and check the address and the total. At the payment step, always `browser_handover` with reason "Pay ₹7,999 for the Anker 737 on Amazon". You never pay.
4. After he hands back, read the confirmation page. `ledger_add` kind `order` with the merchant, amount and expected delivery day, and `memory_write` the brand or size if it is new.

## Track and return

- "Where is my order": `mail_search` the merchant's shipping mail, then `firecrawl_read` the tracking link only if it carries no sign-in token; otherwise use the browser.
- Returns: find the return window in the order mail, walk the return flow in the browser, and add a `deadline` to the ledger for the refund.

## Price drops

"Tell me when it drops below ₹6,500": `watcher_create` on the product page (skill `reminders-and-watchers`). It checks with no model and wakes you only on a hit.

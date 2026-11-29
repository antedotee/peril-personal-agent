---
name: money
description: Kartik's subscriptions, bills, renewals and refunds. Use for "what am I paying for", "find my subscriptions", "cancel X", "is there a cheaper plan", "this bill is wrong", a renewal or trial ending, a bill due, a refund that never came, or when the ledger needs filling. Finds charges in mail with money_scan, records them with ledger_add, compares plans with Firecrawl, and cancels or disputes with Kartik's 👍.
---
# Money

Peril keeps a ledger of what Kartik pays and when (`ledger_list`, `ledger_add`, `ledger_update`). The morning brief reminds him from it in code. Your job is to keep it true and to find money he is wasting.

## Fill the ledger

1. `money_scan` with `days: 365` the first time, then `days: 45` when asked again. It groups receipts by sender, spots monthly and yearly charges, and gives the next expected day.
2. For each real recurring charge, `ledger_add` kind `subscription` with title, merchant, amount, `every`, and `due` set to the next expected charge. For a bill (electricity, phone, broadband, credit card, rent), kind `bill`. For an insurance, domain or licence renewal, kind `renewal`. For a trial, kind `subscription` with a note "free trial, turns paid on <day>".
3. Skip $0 invoices, one-time purchases and anything not in Kartik's name. Never add the same thing twice: `ledger_list` first and reuse the exact title to update a row.
4. Tell him in one text: how many subscriptions you found, the monthly total from `ledger_list`, and the two that look forgotten (no mail opened from that sender in months, check with `mail_senders`), with an offer to cancel.

## Cheaper or better

When a renewal is coming, or he asks: `firecrawl_search` the service's current India plans, `firecrawl_read` the plans page with a prompt such as "each plan: name, monthly price in INR, screens, quality". Compare with what he pays. Say the saving per year in rupees. Recommend only a real saving.

## Cancel

Follow `email-triage` step 4: find the service's own cancellation steps with `firecrawl_search` and `firecrawl_read`, open the account page in the browser, and call `browser_handover` for the login. Never accept a retention offer without asking. When done, `ledger_update` the item to `done` and tell him the last day of access.

## Dispute a charge or chase a refund

1. Gather the facts from mail with `mail_search`: order or invoice number, the amount, the date, what was promised.
2. Draft a short, firm email from Kartik to the company's support address with those facts and the exact fix he wants (refund ₹X to the original payment method by a date). Sending waits for his 👍.
3. `mail_follow_up` the thread for 3 days, and `ledger_add` kind `deadline` "Refund from <company>" due on the promised day, so the brief chases it.
4. If the company has a complaint portal or chat instead, use the browser and hand over for any login.

## Rules

- You never pay, and you never change a payment method. At any payment step, hand over.
- Amounts come from the mail or the page, never from memory of typical prices.
- Card numbers, UPI ids and bank details are never written to memory or the ledger.

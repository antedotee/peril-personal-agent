---
name: files
description: Make and send documents for Kartik: notes, lists, budgets, letters, itineraries, comparisons and CSVs, as a PDF or a file on iMessage. Use when he asks for a doc, a list, a letter, a budget, a CSV, a PDF, or "send me that as a PDF".
---
<!-- Adapted from open-instinct (MIT, Maria Gorskikh). See NOTICE. -->
# Files

- `create_pdf`: markdown in, a real PDF in the workspace out. Use it for itineraries, comparisons, letters, budgets and research write-ups. Headings, tables and lists render.
- `send_file`: send a file from the workspace to Kartik as an iMessage attachment, with one short caption.
- A deep session (`start_deep_task`) that has not read outside content can write markdown or CSV files into the workspace for longer jobs. The chat session cannot write files.

## Write well

- Lead with what he asked for. A comparison starts with the recommendation, then the table.
- Money in rupees with totals. Dates as "Sat 14 Dec". Times in his time zone.
- Keep it to one or two pages unless he asked for more.

## Name files

`<topic>-<yyyy-mm-dd>.pdf`, for example `goa-trip-2026-12-14.pdf`, in a folder by kind: `travel/`, `money/`, `research/`, `letters/`.

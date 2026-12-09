# InvoiceLeaf Holded Integration

Imports the sales invoices you issue in Holded into InvoiceLeaf as fully structured receivable documents, and records the payments made on them. It uses the Holded API v2.

## What it does

- **Import Holded Invoices** (checks Holded every 6 hours by default): approved sales invoices are created as structured documents straight from the Holded API: invoice number, issue and due date, currency, net, tax and total amounts, amount due, line items, tax breakdown, and the customer resolved to an InvoiceLeaf company. They do not run through the OCR processing pipeline. The Holded PDF is attached as the original file. Each invoice is imported once.
- **Payments**: the payments recorded on an imported invoice in Holded are recorded as incoming payments allocated to that document, which marks it paid or partially paid. Payments added in Holded after the import are recorded on a later check. Each payment is recorded once.
- **Test Holded Connection** (action): checks that the API key can read invoices and contacts.

## Setup

1. In Holded, go to Settings > API and click "Generate new key".
2. Give the key read access to invoices (`sales:invoices.read`) and contacts (`contacts:contacts.read`). It needs no other permission.
3. Copy the key (Holded shows it only once) and paste it in the InvoiceLeaf connection settings.
4. Run "Test Holded Connection" to verify.

## API quota

Holded counts every API call against a monthly quota that depends on your Holded plan (for example 500 calls a month on Starter), shared by all keys and integrations of the account. On monthly Holded plans, going over the quota moves the account to a bigger plan unless automatic upgrades are switched off. The integration keeps its usage low:

- A check costs one call per 100 invoices it lists. At the default interval of 6 hours that is about 120 calls a month.
- A new invoice costs up to three calls: the customer (once per customer), the invoice with its payments (only when something is paid), and the PDF.
- A payment added to an imported invoice costs one call.
- A single check sends at most 40 requests; whatever is left is imported by the next check.

Lower the sync interval only if your plan has room for it.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Initial Import Lookback (days) | 90 | The first check imports invoices dated in this many past days. Later checks continue from where the last one stopped. |
| Sync Interval (hours) | 6 | How often Holded is checked, from 1 to 24 hours. |
| Attach Invoice PDF | on | Stores the Holded PDF as the document file. The document data comes from the API either way. Turning it off saves one call per invoice. |

## Limitations

- Import only: nothing is written to Holded.
- Only approved sales invoices are imported. Drafts, cancelled invoices, credit notes, sales receipts, estimates, proformas and purchases are not.
- The Holded API cannot list invoices by when they were changed, only by their issue date. Each check lists the invoices of the last 30 days and anything older that is not imported yet or not fully paid. A draft approved more than 30 days after its invoice date is not imported.
- Payments are picked up for up to a year after the invoice date.
- Payments are only recorded for invoices in your Holded account currency. For invoices in another currency the document is imported, but its payments are not recorded.
- Edits, cancellations or refunds made in Holded after an invoice was imported are not applied to the InvoiceLeaf document.
- The tax breakdown per rate and the line amounts are calculated from the line prices and rates, and only filled in when they add up to the invoice totals from Holded. Otherwise, for example with an equivalence surcharge or several taxes on one line, the document has the invoice totals only. Withholding (IRPF) is not a separate field in InvoiceLeaf: the total is the amount Holded says is payable.

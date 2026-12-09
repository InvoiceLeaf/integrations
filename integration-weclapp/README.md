# InvoiceLeaf weclapp Integration

Imports the sales invoices you issue in weclapp into InvoiceLeaf and records the payments applied to them, so InvoiceLeaf shows which invoices are paid.

Import only: nothing is written back to weclapp, and purchase invoices are not imported.

## What it does

- **Import weclapp Invoices** (hourly): issued sales invoices (status "document created" or "open item created") that changed since the last run are created as structured documents straight from the weclapp API data: invoice number, invoice date, due date, currency, net, VAT and gross totals, open amount, line items including shipping costs, VAT breakdown per tax, and the customer resolved to an InvoiceLeaf company. They do not run through the OCR pipeline. The latest weclapp invoice PDF is attached as the original file (configurable). Each invoice is imported once.
- **Payments**: every payment application on the invoice's open item is recorded as an incoming payment allocated to the document, which marks it paid or partially paid. Payments that exist when the invoice is imported are recorded right away; payments applied later are picked up from changed open items on the following runs. Each payment application is recorded once.
- **Test weclapp Connection** (action): reads one sales invoice and one open item to verify the token, the tenant and the permissions.

The first run imports invoices changed within the initial lookback window. After that, each run continues from a stored checkpoint (the newest change it fully processed), so only new and changed invoices are read.

## Setup

1. In weclapp, open **My settings > API** and copy your API token. The integration reads data with the permissions of that weclapp user, so the user needs read access to sales invoices and open items.
2. Install the integration in InvoiceLeaf, paste the token in the connection settings, and enter your tenant in the integration settings: the part before `.weclapp.com` in your weclapp address (`meinefirma` for `meinefirma.weclapp.com`). Pasting the full address also works.
3. Run "Test weclapp Connection" to verify.

## Settings

| Setting | Default | Description |
|---|---|---|
| Tenant | (required) | The part before `.weclapp.com` in your weclapp address. |
| Initial Sync Lookback (days) | 90 | The first run imports invoices changed within this many days. Maximum 730. |
| Max Invoices Per Run | 100 | Invoices read per run, and separately open items read for payments. The rest follow on the next hourly runs. Maximum 500. |
| Attach weclapp PDF | on | Stores the latest weclapp invoice PDF as the document file. |

## Limitations

- Only standard sales invoices with status "document created" or "open item created" are imported. Drafts ("new", "entry completed"), cancelled invoices and credit notes are skipped. An invoice cancelled after its import stays in InvoiceLeaf.
- Changes to an invoice after its import (amounts, items, customer) are not applied to the document.
- weclapp does not report a payment date on a payment application. The date recorded in InvoiceLeaf is the day the payment was applied in weclapp.
- Payments are recorded only for invoices in your weclapp company currency, because the API does not document which currency the applied amounts are in for foreign currency invoices. Those invoices are still imported, without payments.
- Payments removed in weclapp are not reversed in InvoiceLeaf.
- A cash discount (Skonto) granted on a payment is not recorded as a payment, so the document keeps the discount as an open amount.
- With "net" sales channels the line items carry the net unit price. With "gross" sales channels the unit price is left out, because weclapp's unit price includes VAT there; the line totals are still exact.
- When a header discount or surcharge applies to items with different taxes, the VAT breakdown per tax is left out. The totals are still exact.
- weclapp may hold API requests in a queue for up to 30 seconds under heavy load. The InvoiceLeaf runtime stops waiting for a request after 30 seconds, so a run can fail at such times; the next run continues from the checkpoint.

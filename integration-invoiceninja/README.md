# InvoiceLeaf Invoice Ninja Integration

Imports the sales invoices you write in Invoice Ninja (v5, hosted at invoicing.co or self-hosted) into InvoiceLeaf as fully structured receivable documents, and records the payments applied to them.

## What it does

- **Import Invoice Ninja Invoices** (hourly): sent, partially paid and paid invoices that were created or changed since the last run are created as structured documents straight from the Invoice Ninja API: invoice number, invoice and due date, currency, net, tax and total amounts, amount due, line items, tax breakdown, and the client resolved to an InvoiceLeaf company. They do not run through the OCR processing pipeline. The Invoice Ninja PDF is attached as the original file. Each invoice is imported once.
- **Payments**: every payment applied to an imported invoice is recorded as an incoming payment allocated to that document, which marks it paid or partially paid. Payments added in Invoice Ninja after the import are recorded on a later run. Each payment is recorded once.
- **Test Invoice Ninja Connection** (action): checks the API token and shows which Invoice Ninja company it belongs to.

## Setup

1. In Invoice Ninja, go to Settings > Account Management > Integrations > API Tokens and create a token.
2. Install the integration in InvoiceLeaf and paste the token in the connection settings.
3. If you host Invoice Ninja yourself, enter its address in the **Invoice Ninja URL** setting. Leave it empty for invoicing.co.
4. Run "Test Invoice Ninja Connection" to verify.

On invoicing.co, the API needs a paid plan. With a free plan Invoice Ninja rejects the token with "Feature not available with free / unpaid account".

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Invoice Ninja URL | empty (https://invoicing.co) | The address of a self-hosted Invoice Ninja, for example `https://invoicing.example.com`. Only an HTTPS address without a path is accepted. |
| Initial Import Lookback (days) | 90 | The first run imports invoices changed in this many past days. Later runs continue from where the last one stopped. |
| Max Invoices Imported Per Run | 50 | Further invoices are imported by the next runs. |
| Attach Invoice PDF | on | Stores the Invoice Ninja PDF as the document file. The document data comes from the API either way. |

## Limitations

- A self-hosted Invoice Ninja must be reachable from the internet on a public HTTPS address. InvoiceLeaf does not connect to private, local or internal network addresses, and installations in a subfolder (an address with a path) are not supported.
- Import only: nothing is written to Invoice Ninja.
- Drafts, cancelled and reversed invoices, archived and deleted invoices, quotes, credits, recurring invoice templates and expenses are not imported.
- Edits, cancellations or deletions made in Invoice Ninja after an invoice was imported are not applied to the InvoiceLeaf document. Only new payments are picked up.
- Cancelled and failed payments are not recorded. Pending payments are, because Invoice Ninja already counts them against the invoice. A refund made after a payment was recorded is not reversed in InvoiceLeaf; record it there by hand.
- One Invoice Ninja payment that pays several invoices becomes one InvoiceLeaf payment per imported invoice, each for the amount applied to that invoice.
- The currency is the client's currency in Invoice Ninja.
- The tax breakdown per rate is only filled in when it is exact: one tax on the invoice itself, or one tax per line item without an invoice discount whose line taxes add up to the invoice tax. Otherwise the document has the invoice tax total only.

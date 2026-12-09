# InvoiceLeaf Papierkram Integration

Imports the sales invoices you write in Papierkram into InvoiceLeaf and records their payments, so InvoiceLeaf shows which invoices are paid.

Import only: nothing is written back to Papierkram, and incoming (purchase) invoices are not imported.

## What it does

- **Import Papierkram Invoices** (hourly): issued sales invoices dated within the lookback window are created as structured documents straight from the Papierkram API data: invoice number, invoice date, due date, net, VAT and gross totals, open amount, line items, VAT breakdown per rate, and the customer resolved to an InvoiceLeaf company. They do not run through the OCR pipeline. The Papierkram PDF is attached as the original file (configurable). Each invoice is imported once.
- **Payments**: when the paid amount of an imported invoice grows, the increase is recorded as an incoming payment allocated to the document, which marks it paid or partially paid. Each run checks the invoices in the lookback window again, so payments made after the import are picked up too.
- **Test Papierkram Connection** (action): lists one invoice to verify the token and subdomain. Uses no API credits.

## Setup

1. Your Papierkram account needs plan M or L. The API is not available on the other plans.
2. In Papierkram, open **Einstellungen > API**, enter a name for a new token (for example "InvoiceLeaf") and copy the token.
3. Install the integration in InvoiceLeaf, paste the token in the connection settings, and enter your account subdomain in the integration settings: the part before `.papierkram.de` in your Papierkram address (`meinefirma` for `meinefirma.papierkram.de`). Pasting the full address also works.
4. Run "Test Papierkram Connection" to verify.

## Settings

| Setting | Default | Description |
|---|---|---|
| Account Subdomain | (required) | The part before `.papierkram.de` in your Papierkram address. |
| Lookback (days) | 90 | Invoices dated within this many days are imported and checked for new payments on every run. Maximum 730. |
| Max New Invoices Per Run | 25 | New invoices imported per run. The rest follow on the next hourly runs. Maximum 100. |
| Attach Papierkram PDF | on | Stores the Papierkram invoice PDF as the document file. Each download uses API credits. |

## API credits and rate limits

- Papierkram includes 10,000 API credits per month on plan M and 20,000 on plan L. More can be booked through Papierkram support.
- Reading invoices costs no credits. PDF downloads do cost credits, once per imported invoice. Turn off "Attach Papierkram PDF" to use no credits at all.
- Papierkram allows up to 120 requests per minute and 300 per 5 minutes per token. Each new invoice needs two requests (details and PDF), which is why new imports are capped per run.
- When the credits are used up, the PDF download fails and the invoice is imported without the file.

## Limitations

- Papierkram's API has no "changed since" filter, so every run reads the invoice list for the whole lookback window. Invoices dated before the window are not imported, and payments on them are no longer picked up once they leave the window.
- Drafts, cancelled invoices and invoices without an invoice number are skipped. An invoice cancelled after its import stays in InvoiceLeaf.
- Papierkram reports no individual payments, only the open amount of an invoice and the date it was paid in full. The integration records each increase of the paid amount as one payment. Its date is the paid-in-full date when the invoice is fully paid, otherwise the day the increase was seen. Payments removed in Papierkram are not reversed in InvoiceLeaf.
- Payments are not recorded for invoices that deduct down payments, because the API does not document how their open amount is calculated.
- All amounts are in EUR. Papierkram does not support other invoice currencies.
- When a document discount or surcharge applies to positions with different VAT rates, the VAT breakdown per rate is left out. The totals are still exact.

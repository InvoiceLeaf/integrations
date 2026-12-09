# InvoiceLeaf Billomat Integration

Imports the invoices you write in Billomat into InvoiceLeaf as structured receivable documents and records the payments entered in Billomat. Nothing is written back to Billomat.

## What it does

- **Import Billomat Invoices** (hourly): open, overdue and paid Billomat invoices are created as structured documents from the API data: invoice number, invoice and due date, currency, net, tax and gross totals, amount due, line items and tax rates. They do not run through OCR. The Billomat client is matched to an InvoiceLeaf company by email or name, or created, and the match is reused for later invoices. The invoice PDF from Billomat is attached as the original file; if the download fails, the invoice is imported without it. Payments on paid and partly paid invoices are recorded and allocated to the document, and payments entered in Billomat later are recorded in the next run.
- **Test Billomat Connection** (action): reads the invoice list with the Billomat ID and API key and reports how many invoices it can see.

## Setup

1. The Billomat API is available on the Business plan and higher.
2. In Billomat, go to **Einstellungen > Mitarbeiter**, enable API access for your user and generate a personal API key.
3. Install the integration in InvoiceLeaf, paste the API key in the connection settings and enter your Billomat ID.
4. Run "Test Billomat Connection" to verify.

## Settings

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| API key (connection) | yes | | The personal API key from step 2. It is sent in the `X-BillomatApiKey` header. |
| Billomat ID | yes | | The first part of your Billomat address: `mycompany` for `mycompany.billomat.net`. The full address is accepted too. |
| Initial Import Lookback (days) | no | 90 | How far back the first run imports invoices, by invoice date (1 to 730). Later runs continue from the last run. |

## Limitations

- Billomat filters invoices and payments by their date, not by when they changed. Each run reads invoices and payments dated up to 30 days before the previous complete run. An invoice finalized, or a payment entered, more than 30 days after its date is not picked up.
- Drafts, canceled invoices, correction invoices and credit notes are not imported, and neither are offers or incoming invoices.
- Changes made in Billomat after the import (editing, canceling, a correction invoice) are not carried over to the imported document.
- Payments of the types "invoice correction" and "credit note" are not recorded as payments because no money was received. Payments deleted in Billomat stay in InvoiceLeaf.
- Unit names (such as "Stunde") are not carried over, because InvoiceLeaf stores UN/ECE unit codes. On invoices with gross prices the unit price is left out, since it includes tax; line totals are always imported.
- Billomat allows a number of API requests per 15 minutes set by your plan, shared by all services on the account that use the API without a registered app. One invoice takes three to five requests. A run imports at most 25 invoices and stops early when fewer than 20 requests are left; the rest follows in the next run.

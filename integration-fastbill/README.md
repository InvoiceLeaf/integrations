# InvoiceLeaf FastBill Integration

Imports the invoices you write in FastBill into InvoiceLeaf as structured receivable documents and records the payments entered in FastBill. Nothing is written back to FastBill.

This integration works with FastBill (my.fastbill.com, API version 1.0). FastBill Automatic, now called Monsum, is a separate product with its own API and is not supported.

## What it does

- **Import FastBill Invoices** (hourly): open, overdue and paid FastBill invoices are created as structured documents from the API data: invoice number, invoice and due date, currency, net, tax and gross totals, amount due, line items and VAT rates. They do not run through OCR. The customer name and address on the invoice become an InvoiceLeaf company, matched by name or created, and the match is reused for later invoices of the same FastBill customer. The invoice PDF is attached as the original file; if the download fails, the invoice is imported without it. Payments listed on the invoice are recorded and allocated to the document, and payments entered in FastBill later are recorded in a following run. An invoice marked as paid without any listed payment is recorded as one payment of the total on its paid date.
- **Test FastBill Connection** (action): reads one invoice with the login email and API key.

## Setup

1. In FastBill, open **Einstellungen** from the menu under your name at the top right. The API key is at the bottom of the page; if none is shown, create one with **Neuen Key generieren**.
2. Install the integration in InvoiceLeaf, paste the API key in the connection settings and enter the email address you log in to FastBill with.
3. Run "Test FastBill Connection" to verify.

## Settings

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| API key (connection) | yes | | The API key from step 1. |
| Login Email | yes | | The email address you log in to FastBill with. FastBill checks it together with the API key (HTTP Basic authentication). |
| Initial Import Lookback (days) | no | 90 | How far back the first run reaches (1 to 730). Later runs continue from the last run. |

## Limitations

- Each run reads the invoices FastBill reports as changed since the day before the previous complete run, plus the invoices dated or paid in the 7 days before it. The first run reads invoices changed, dated or paid within the lookback.
- Drafts, cancellation invoices (Stornorechnungen) and canceled invoices are not imported, and neither are estimates, recurring invoice templates, expenses or revenues.
- Changes made in FastBill after the import (editing, canceling) are not carried over to the imported document.
- Payments deleted in FastBill stay in InvoiceLeaf.
- FastBill's invoice data has no customer email, so customers are matched to existing InvoiceLeaf companies by name only.
- Unit names (such as "Stunden") are not carried over, because InvoiceLeaf stores UN/ECE unit codes. On invoices with gross prices the unit price is left out, since it includes tax; line totals are always imported.
- FastBill allows 50 (Solo) to 1000 (Premium) API calls per hour per account, shared with other services that use the API. A run makes three calls, plus one for each further page of 100 invoices. A run imports at most 25 invoices; the rest follows in the next run.

# InvoiceLeaf easybill Integration

Imports the invoices you write in easybill into InvoiceLeaf as fully structured receivable documents, together with the payments booked on them in easybill.

The integration only reads from easybill. It never creates or changes anything in your easybill account.

## What it does

- **Import easybill Invoices** (hourly): finalized invoices (document type `INVOICE`, not drafts) created or changed since the last run are created as structured documents directly from the easybill API data: invoice number, invoice date, due date, currency, net, tax and total amounts, line items and one tax item per VAT rate. They do NOT run through the OCR processing pipeline. The customer is resolved to an InvoiceLeaf company: an existing company with the same email or name is reused, otherwise one is created from the customer's address data, and the link is remembered so later invoices of the same customer reuse it. The easybill standard PDF is attached as the original file.
- **Payments**: payments booked on an imported invoice in easybill are recorded as incoming payments in InvoiceLeaf and allocated to the document, so it is marked paid or partially paid. This covers invoices that are already paid when they are imported and payments added in easybill later. Each easybill payment is recorded once.
- **Test easybill Connection** (action): makes one request to verify the API key can read invoices.

## Setup

1. In easybill, click your user name at the bottom left and open **Profil und Einstellungen**.
2. Scroll down to **API Key**. If no key is shown yet, click **Neuen Schlüssel generieren** and then **Speichern** at the top right.
3. Install the integration in InvoiceLeaf and paste the key in the connection settings.
4. Run "Test easybill Connection" to verify.

easybill requires you to renew the API key at least once a year. Paste the new key into the connection settings when you do.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Initial Import Lookback (days) | 90 | The first run imports invoices created or changed in this many past days (1 to 730). Later runs continue from the stored checkpoint. |

## Limitations

- Only invoices are imported. Credit notes (`CREDIT`), cancellation invoices (`STORNO`, `STORNO_CREDIT`), offers, orders, delivery notes, proforma invoices, recurring invoice templates and drafts are skipped. InvoiceLeaf has no credit note document type that an integration can create, so credit notes and cancellations are left out of this version.
- An invoice that is already cancelled in easybill when it is first seen is not imported. An invoice cancelled after its import stays in InvoiceLeaf; delete or adjust it there.
- Changes made in easybill after an invoice was imported (amounts, items, customer) are not copied to the InvoiceLeaf document. New payments are.
- Payments deleted in easybill are not reversed in InvoiceLeaf.
- Text lines and items marked as not charged (`POSITION_NOCALC`) are not imported as line items. Item units are not imported.
- When a discount on the whole invoice applies to items with different VAT rates, the document totals are imported but the per-rate tax breakdown is left out.
- easybill allows 10 API requests per minute on the PLUS plan and 60 on BUSINESS. Each imported invoice needs one request for its PDF. When easybill reports the limit, or a run reaches its time limit, the run stops and the next hourly run continues where it stopped, so a large backlog is imported over several runs.
- Amounts come from easybill in cents and are converted to decimal amounts without rounding.

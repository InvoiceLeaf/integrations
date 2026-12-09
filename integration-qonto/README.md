# InvoiceLeaf Qonto Integration

Imports the receipts and invoices you collect in Qonto into InvoiceLeaf as documents. Every file goes through InvoiceLeaf's normal OCR processing, the same as an upload.

The integration does not import bank transactions and does not record payments. To see your Qonto transactions in InvoiceLeaf, connect the bank account under Bank Accounts instead.

## What it does

- **Import Qonto Receipts** (hourly): reads the completed transactions of your Qonto accounts that have attachments, and imports every attached PDF, JPEG or PNG file. The document description names the transaction, for example `Qonto transaction: Le Petit Bistro, -16.00 EUR, 2026-11-30`. A receipt you attach in Qonto weeks after the payment is still picked up, because the integration follows the date the transaction was last changed.
- **Import Qonto Supplier Invoices** (hourly): imports the file of each supplier invoice in Qonto, including documents still in Document Review. Discarded invoices and documents Qonto marks as non-financial are skipped.
- **Test Qonto Connection** (action): reads your Qonto organization and its bank accounts to check the login and secret key.

Each file is imported once. When the same file is both a transaction receipt and a supplier invoice, Qonto gives it one attachment ID, and whichever import sees it first creates the document.

## Setup

1. In the Qonto web app, open **Integrations and Partnerships > API key**. If you have several organizations, switch to the one you want to connect first.
2. Click **Generate** if there is no secret key yet. Copy the **secret key** and note the **login** shown on the same page.
3. Install the integration in InvoiceLeaf, paste the secret key in the connection settings, and enter the login in the integration settings.
4. Run "Test Qonto Connection" to verify.

## Settings

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| Qonto Login | yes | | The login shown next to the secret key on the Qonto API key page. |
| Initial Lookback (days) | no | 90 | How far back the first run looks. Later runs continue from where the previous run stopped. |
| Bank Account | no | all accounts | IBAN or Qonto account ID. When set, receipts come from this account only. Supplier invoices are not tied to an account and are always imported. |

## Limitations

- Receipts cannot be attached to Qonto transactions from InvoiceLeaf. The integration only reads from Qonto.
- Only PDF, JPEG and PNG files are imported. Other files, such as XML e-invoices, are skipped.
- Only completed transactions are read. A receipt on a pending transaction is imported after the transaction completes. Receipts on declined transactions are not imported.
- Each run imports up to 50 files. A larger backlog, for example on the first run, is imported over the following hourly runs.
- Regenerating the secret key in Qonto revokes the old one. Paste the new key into the connection settings afterwards.

# InvoiceLeaf Mollie Integration

Records paid Mollie payments as payments in InvoiceLeaf and allocates them to existing invoices where possible.

The integration only records payments; it does not import documents. Invoices must already exist in InvoiceLeaf (created there or imported from another source). The integration matches Mollie payments to them by the invoice number in the payment description or metadata.

## What it does

- **Sync Mollie Payments** (hourly): every Mollie payment with status `paid` is recorded as an incoming payment with its amount, currency, payment date, payment method, payer name and email (when Mollie has them) and description. When the payment points to exactly one open InvoiceLeaf invoice (see matching rules below), the payment is allocated to it, marking the invoice as paid or partially paid. All other payments are recorded as unmatched payments for manual reconciliation (configurable). Each Mollie payment is recorded at most once (mapping and external reference deduplication).
- Payments that are still `open`, `pending` or `authorized` (bank transfers, SEPA direct debits, payments waiting for capture) are remembered and checked again on every run until Mollie reports them as paid, failed, canceled or expired.
- **Test Mollie Connection** (action): lists one payment with the API key to confirm the key is valid and can read payments, and reports whether it is a live or test key.

## Setup

1. Log in to the Mollie Web App and go to **Developers > API keys**.
2. Select the website profile whose payments you want in InvoiceLeaf and copy its **Live API key** (starts with `live_`). Mollie shows a key only once, when it is created; if you no longer have it, create a new API key for the profile and copy it right away. To try the integration first, use the **Test API key** (starts with `test_`).
3. Install the integration in InvoiceLeaf and paste the key in the connection settings.
4. Run "Test Mollie Connection" to verify.

Advanced access tokens (`access_...`) are not accepted; use the API key of the website profile. Each website profile has its own API keys, so install the integration once per profile.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Initial Sync Lookback (days) | 30 | How far back the first run looks for payments. Later runs continue from a stored checkpoint. |
| Max Payments Per Run | 100 | Upper limit of new payments processed per run. The rest follow on the next run. |
| Match By Invoice Number | on | Allocate a payment to the invoice whose number appears in its description or metadata. |
| Record Unmatched Payments | on | Record payments without a matching invoice as unmatched payments. When off, they are skipped. |

## Matching rules

- The invoice number must appear as a separate word in the payment description or in a metadata value, for example `Invoice RE-2026-001` or `{"invoice": "RE-2026-001"}`. Surrounding punctuation is ignored. Words without a digit are not considered, and invoice numbers that contain spaces cannot be matched.
- The word must exactly equal the invoice number of an InvoiceLeaf document that is not paid yet, is not cancelled and has the same currency as the payment.
- Only one such document may match. Zero or several matches leave the payment unmatched.
- The full payment amount is allocated, so a partial payment marks the invoice as partially paid.

## Limitations

- Refunds and chargebacks are not recorded. A refunded payment stays recorded with its original amount; record adjustments manually if needed.
- Settlements, Mollie fees and the invoices Mollie sends you for its fees are not imported. They require an organization access token, which this version does not use.
- Payments that are canceled, expired or failed are never recorded. Payments with an amount of zero are skipped.
- The payment date is the date (UTC) Mollie marked the payment as paid.
- Payments made with a test key are recorded too and carry the note "Mollie test mode payment". Switching between a test and a live key starts the sync again from the lookback window.
- The first run reads at most 5,000 payments back. With more payments in the lookback window, it starts from the oldest one it read.

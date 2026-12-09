# InvoiceLeaf GoCardless Integration

Records collected GoCardless payments in InvoiceLeaf and allocates them to existing invoices where possible.

GoCardless collects Direct Debit and bank payments for invoices you issue elsewhere, so this integration does not import any documents. It only records payments. Invoices must already exist in InvoiceLeaf (created there or imported from another source); the integration then matches GoCardless payments to them by invoice number.

## What it does

- **Sync GoCardless Payments** (hourly): every payment that GoCardless confirmed as collected (a `confirmed` payment event) is recorded as an incoming payment, dated with the payment's charge date. Payer name and email come from the customer behind the payment's mandate. When the payment reference, description or a metadata value contains the invoice number of exactly one open InvoiceLeaf invoice in the same currency, the payment is allocated to that invoice, marking it as paid (or partially paid). All other payments are recorded as unmatched payments for manual reconciliation (configurable). Each payment is recorded at most once (mapping + external reference deduplication).
- **Test GoCardless Connection** (action): reads one payment event to verify the access token and environment.

## Setup

1. Sign in to the GoCardless dashboard as an admin (only admins can create access tokens).
2. Go to **Developers** > **API settings**, click **Create** and choose **Access token**.
3. Name the token, choose the **read-only** scope and click **Create access token**. Copy the token right away; GoCardless shows it only once. A read-write token works as well, but the integration only reads data.
4. Install the integration in InvoiceLeaf, paste the token in the connection settings and pick the **environment** (live, or sandbox for a token from the sandbox dashboard) in the integration settings.
5. Run "Test GoCardless Connection" to verify.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Environment | live | `live` for api.gocardless.com, `sandbox` for api-sandbox.gocardless.com. Must match where the token was created. |
| Initial Sync Lookback (days) | 30 | How far back the first run looks for collected payments. Later runs continue from a stored checkpoint. |
| Max Payments Per Run | 50 | Upper limit of payments handled per run. The rest follow in the next runs, oldest first. |
| Match Invoice Numbers | on | Allocate a payment when its reference, description or metadata names exactly one open invoice. |
| Record Unmatched Payments | on | Also record payments that match no invoice, as unmatched payments. |

## Matching rules

- The reference, description and metadata values are split into words. Words with at least three characters and at least one digit are compared with the invoice numbers of InvoiceLeaf documents (case-insensitive, whole word).
- Only open invoices count: not a supplier invoice, not cancelled, not fully paid, an amount due above zero when one is set, and the same currency as the payment.
- Exactly one matching invoice is required. No match or several matches leave the payment unmatched.

## Limitations

- Refunds, chargebacks and late failures are not reversed in InvoiceLeaf. A payment that already failed or was charged back when the sync first sees it is skipped. A payment that was partly or fully refunded before the sync saw it is recorded with its full amount and a note with the refunded amount. Record adjustments manually if needed.
- Payments are recorded with the amount collected from the customer, before GoCardless fees. Payouts are not imported.
- If the customer lookup fails (for example because the customer's data was removed in GoCardless), the payment is recorded without payer details.

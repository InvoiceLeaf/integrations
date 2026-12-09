# InvoiceLeaf SumUp Integration

Records successful SumUp payments in InvoiceLeaf and allocates them to existing invoices where possible.

SumUp takes card payments at the counter and online, usually for sales that have no invoice in InvoiceLeaf, so this integration does not import any documents. It only records payments. Most of them stay unmatched, which is expected; a payment is allocated only when its description names the invoice it pays.

## What it does

- **Sync SumUp Payments** (hourly): every successful SumUp payment is recorded as an incoming payment, dated with the day the transaction was made. The payment method (online or card reader, entry mode, card brand) is written to the payment notes. When the transaction description contains the invoice number of exactly one open InvoiceLeaf invoice in the same currency, the payment is allocated to that invoice, marking it as paid (or partially paid). All other payments are recorded as unmatched payments for manual reconciliation (configurable). Each transaction is recorded at most once (mapping + external reference deduplication).
- **Test SumUp Connection** (action): reads the transaction history of the merchant account to verify the API key and merchant code.

## Setup

1. Sign in to the SumUp dashboard at me.sumup.com.
2. Open your profile, then **Settings** > **For Developers** > **Toolkit** > **API Keys**, and click **Create**.
3. Name the key and copy the secret key right away; SumUp shows it only once.
4. Install the integration in InvoiceLeaf and paste the secret key in the connection settings.
5. If your login has access to more than one SumUp merchant account, enter the merchant code of the account to sync in the integration settings. With a single merchant account, leave it empty; the integration finds it.
6. Run "Test SumUp Connection" to verify. It names the merchant code it uses, or lists the merchant accounts to choose from.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Merchant Code | empty | Merchant account to sync. Only needed when the API key has access to several merchant accounts. |
| Initial Sync Lookback (days) | 30 | How far back the first run looks for payments. Later runs continue from a stored checkpoint. |
| Max Transactions Per Run | 50 | Upper limit of transactions handled per run. The run stops after the page of up to 50 transactions that reaches the limit; the rest follow in the next runs. |
| Match Invoice Numbers | on | Allocate a payment when its description names exactly one open invoice. |
| Record Unmatched Transactions | on | Also record payments that match no invoice, as unmatched payments. |

## Matching rules

- The transaction description is split into words. Words with at least three characters and at least one digit are compared with the invoice numbers of InvoiceLeaf documents (case-insensitive, whole word).
- Only open invoices count: not a supplier invoice, not cancelled, not fully paid, an amount due above zero when one is set, and the same currency as the payment.
- Exactly one matching invoice is required. No match or several matches leave the payment unmatched.

## Limitations

- Refunds and chargebacks are not reversed in InvoiceLeaf. A transaction that was refunded (fully or partly) or charged back before the sync first sees it is skipped. A refund or chargeback after the payment was recorded is not picked up. Record adjustments manually if needed.
- Payments are recorded with the total transaction amount, before SumUp fees. Payouts are not imported.
- The SumUp transaction history has no customer details, so payments are recorded without payer name or email.
- If one transaction cannot be recorded, the sync stops at its page and reads that page again on the next run, so later transactions wait until the problem is fixed.

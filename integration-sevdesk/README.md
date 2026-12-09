# sevDesk Integration

Bi-directional InvoiceLeaf <-> sevDesk invoice synchronization.

## Features

- Scheduled outbound invoice sync (`syncInvoices`)
- Sales invoices (`accountingType` RECEIVABLE or UNKNOWN) become sevDesk invoices (`Invoice/Factory/saveInvoice`)
- Supplier invoices (`accountingType` PAYABLE) become sevDesk expense vouchers (Belege, `Voucher/Factory/saveVoucher` with `creditDebit: "C"`), never sales invoices
- Event-driven outbound sync for create/update/processed (`syncInvoiceEvent`)
- Event-driven outbound cancellation on delete (`deleteInvoiceEvent`); supplier invoice vouchers are left unchanged
- Scheduled inbound sevDesk import (`pullInvoicesFromSevdesk`)
- Contact resolution/creation in sevDesk
- Idempotent mapping via `context.mappings`
- Sync checkpoint persistence via `context.state`
- Document sync metadata writeback via `context.data.patchDocumentIntegrationMeta(...)`
- Connection diagnostics (`testConnection`)

## Runtime Requirements

- `context.credentials.getApiKey('sevdesk')` (or `config.apiKey` fallback)
- `context.state.get/set(...)`
- `context.mappings.get/upsert/findByExternal(...)`
- `context.data.listDocuments(...)`
- `context.data.getDocument(...)`
- `context.data.importDocument(...)`
- `context.data.patchDocumentIntegrationMeta(...)`

## Setup Notes

- sevDesk uses API-key auth (`Authorization` header with the raw 32-char token).
- If the connection UI for API-key providers is unavailable, set `apiKey` directly in integration configuration.
- `targetStatus=200` is applied using `Invoice/{invoiceId}/sendBy` after invoice creation.
- If auto-discovery cannot find IDs from existing invoices, set `contactPersonId` and `addressCountryId` explicitly.

## Supplier Invoices (Vouchers)

- A voucher needs a booking account. On sevDesk bookkeeping 2.0 set `expenseAccountNumber`
  (for example 4930 in SKR03 or 6815 in SKR04); it is resolved through
  `/ReceiptGuidance/forAccountNumber`, which also checks that the account takes expenses
  and allows `expenseTaxRuleId` (default 9, Vorsteuerabziehbare Aufwendungen). On
  bookkeeping 1.0 set `expenseAccountingTypeId`; the voucher then uses `taxType`.
  Until the account is set, supplier invoices fail with a message saying so, and sales
  invoices keep syncing.
- Positions: one per VAT rate from the document's tax breakdown, otherwise one for the
  net amount, otherwise one for the gross amount. All use the same booking account.
- A voucher is created once, after the document is processed, with status
  `voucherStatus` (50 draft by default, or 100 open). Later changes to the document are
  not sent, because sevDesk only lets drafts change and the voucher is the bookkeeper's
  record from then on. Deleting the document leaves the voucher in sevDesk.
- New supplier contacts are created in the sevDesk category Supplier (2).
- The PDF is not attached: the plugin runtime can only send text request bodies, and
  `Voucher/Factory/uploadTempFile` needs a multipart file upload.
- The runtime delivers document money fields as decimal strings; the plugin converts
  them (`toAmount`) before any arithmetic.

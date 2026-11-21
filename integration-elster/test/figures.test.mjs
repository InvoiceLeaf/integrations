// The host only files when the figures sent with the submit hash to the figures that were
// approved from the preview. This checks that both come out byte-identical for the same
// documents. Runs against the compiled dist (npm test builds first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewUstva, submitUstva } from '../dist/index.js';

const DOCUMENTS = [
  {
    id: 'sale-1',
    accountingType: 'RECEIVABLE',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 1234.56, taxPercentage: 19, taxAmount: 234.57 }],
  },
  {
    id: 'purchase-1',
    accountingType: 'PAYABLE',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 500, taxPercentage: 19, taxAmount: 95 }],
  },
  {
    id: 'unknown-1',
    accountingType: 'UNKNOWN',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 80.5, taxPercentage: 7, taxAmount: 5.64 }],
  },
];

function makeContext() {
  const calls = { listDocuments: 0, submit: [] };
  const context = {
    config: { steuernummer: '9198011310010', companyName: 'Muster GmbH' },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    data: {
      async listDocuments() {
        calls.listDocuments += 1;
        return { items: DOCUMENTS, hasMore: false };
      },
    },
    filing: {
      async submit(input) {
        calls.submit.push(input);
        return { transferTicket: 'TT-1' };
      },
    },
  };
  return { context, calls };
}

test('submit-ustva sends exactly the preview result as figuresJson', async () => {
  const preview = makeContext();
  const previewResult = await previewUstva({ period: '2026-03' }, preview.context);
  assert.equal(previewResult.success, true);
  assert.ok(previewResult.review.length > 0, 'fixture should produce a review bucket');

  const submit = makeContext();
  const submitResult = await submitUstva(
    { period: '2026-03', confirmToken: 'token', figuresHash: 'hash' },
    submit.context
  );
  assert.equal(submitResult.success, true);
  assert.equal(submit.calls.submit.length, 1);
  assert.equal(submit.calls.listDocuments, 1, 'XML and figures come from one fetch');

  const sent = submit.calls.submit[0];
  assert.equal(sent.figuresJson, JSON.stringify(previewResult));
  assert.equal(sent.figuresHash, 'hash');
  assert.equal(sent.confirmToken, 'token');
});

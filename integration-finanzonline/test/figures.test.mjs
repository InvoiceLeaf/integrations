// The host only opens a production filing when the figures sent to beginExternal hash to
// the figures that were approved from the preview. This checks that both come out
// byte-identical for the same documents. Runs against the bundled dist (npm test builds
// first). beginExternal throws after recording its input, so nothing is transmitted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewU30, previewZm, submitU30, submitZm } from '../dist/index.js';

const DOCUMENTS = [
  {
    id: 'sale-at',
    accountingType: 'RECEIVABLE',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 1000.1, taxPercentage: 20, taxAmount: 200.02 }],
  },
  {
    id: 'purchase-at',
    accountingType: 'PAYABLE',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 300, taxPercentage: 20, taxAmount: 60 }],
  },
  {
    id: 'sale-de',
    accountingType: 'RECEIVABLE',
    taxTreatment: 'EU_INTRA_COMMUNITY',
    netAmount: 2500.4,
    receiver: { vatId: 'DE123456789' },
    taxItems: [{ netAmount: 2500.4, taxPercentage: 0, taxAmount: 0 }],
  },
  {
    id: 'sale-no-uid',
    accountingType: 'RECEIVABLE',
    taxTreatment: 'EU_REVERSE_CHARGE',
    netAmount: 310,
    taxItems: [{ netAmount: 310, taxPercentage: 0, taxAmount: 0 }],
  },
  {
    id: 'unknown-1',
    accountingType: 'UNKNOWN',
    taxTreatment: 'DOMESTIC_TAXABLE',
    taxItems: [{ netAmount: 42, taxPercentage: 20, taxAmount: 8.4 }],
  },
];

const STOP = 'stop before transmission';

function makeContext() {
  const calls = { listDocuments: 0, beginExternal: [] };
  const context = {
    config: { steuernummer: '123456789', companyName: 'Muster GmbH', uid: 'ATU12345678' },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    credentials: {
      async getApiKey() {
        return JSON.stringify({ tid: 't', benid: 'b', pin: 'p', herstellerid: 'ATU12345678' });
      },
    },
    data: {
      async listDocuments() {
        calls.listDocuments += 1;
        return { items: DOCUMENTS, hasMore: false };
      },
    },
    filing: {
      async beginExternal(input) {
        calls.beginExternal.push(input);
        throw new Error(STOP);
      },
      async completeExternal() {
        throw new Error('completeExternal must not run in this test');
      },
    },
  };
  return { context, calls };
}

for (const [label, preview, submit, formType] of [
  ['U30', previewU30, submitU30, 'u30'],
  ['ZM', previewZm, submitZm, 'zm'],
]) {
  test(`${label}: beginExternal receives exactly the preview result as figuresJson`, async () => {
    const previewResult = await preview({ period: '2026-08' }, makeContext().context);
    assert.equal(previewResult.success, true, previewResult.error);
    assert.ok(previewResult.review.length > 0, 'fixture should produce a review bucket');

    const run = makeContext();
    const result = await submit(
      { period: '2026-08', confirmToken: 'token', figuresHash: 'hash' },
      run.context
    );
    assert.equal(result.success, false);
    assert.equal(result.error, STOP);
    assert.equal(run.calls.beginExternal.length, 1);
    assert.equal(run.calls.listDocuments, 1, 'XML and figures come from one fetch');

    const sent = run.calls.beginExternal[0];
    assert.equal(sent.formType, formType);
    assert.equal(sent.figuresJson, JSON.stringify(previewResult));
    assert.equal(sent.figuresHash, 'hash');
    assert.equal(sent.confirmToken, 'token');
  });
}

import { describe, expect, it } from 'vitest';
import { describeGoCardlessError, minorUnitsToDecimalString } from '../gocardless/client.js';
import { extractInvoiceNumberCandidates } from '../invoiceMatch.js';

describe('minorUnitsToDecimalString', () => {
  it.each([
    [11900, '119.00'],
    [5, '0.05'],
    [0, '0.00'],
    [123456789, '1234567.89'],
    [-250, '-2.50'],
  ])('converts %d minor units to %s', (amount, expected) => {
    expect(minorUnitsToDecimalString(amount)).toBe(expected);
  });

  it('rejects amounts that are not whole minor units', () => {
    expect(() => minorUnitsToDecimalString(10.5)).toThrow('Invalid GoCardless amount');
    expect(() => minorUnitsToDecimalString(Number.NaN)).toThrow('Invalid GoCardless amount');
  });
});

describe('describeGoCardlessError', () => {
  it('uses the message and reason of a GoCardless error body', () => {
    const body = JSON.stringify({
      error: { message: 'Rate limit exceeded', errors: [{ reason: 'rate_limit_exceeded', message: 'x' }] },
    });
    expect(describeGoCardlessError(429, body)).toBe(
      'GoCardless API request failed with status 429: Rate limit exceeded (rate_limit_exceeded)'
    );
  });

  it('explains 401 and 403 responses', () => {
    expect(describeGoCardlessError(401, '')).toBe('GoCardless rejected the access token');
    expect(describeGoCardlessError(403, '{"error":{"message":"Forbidden"}}')).toBe(
      'The GoCardless access token is not allowed to read this resource: Forbidden'
    );
  });
});

describe('extractInvoiceNumberCandidates', () => {
  it('returns words with a digit from all texts, without duplicates', () => {
    expect(
      extractInvoiceNumberCandidates(['Invoice #INV-100, thanks.', 'inv-100', null, undefined, 'Order 2026/07.'])
    ).toEqual(['INV-100', '2026/07']);
  });

  it('ignores short words and words without digits', () => {
    expect(extractInvoiceNumberCandidates(['Cappuccino x2 to go'])).toEqual([]);
  });

  it('caps the number of candidates', () => {
    expect(extractInvoiceNumberCandidates(['A-1 B-2 C-3 D-4 E-5 F-6 G-7'])).toEqual(['A-1', 'B-2', 'C-3', 'D-4', 'E-5']);
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildHistoryQuery,
  describeSumUpError,
  majorAmountToDecimalString,
  nextPageQuery,
} from '../sumup/client.js';

describe('majorAmountToDecimalString', () => {
  it.each([
    [10.1, '10.10'],
    [7, '7.00'],
    [0.07, '0.07'],
    [1.15, '1.15'],
    [1234.5, '1234.50'],
    ['19.99', '19.99'],
    [5000, '5000.00'],
    [-2.5, '-2.50'],
  ])('converts %s to %s', (amount, expected) => {
    expect(majorAmountToDecimalString(amount)).toBe(expected);
  });

  it('rejects a missing or non-numeric amount', () => {
    expect(() => majorAmountToDecimalString(undefined)).toThrow('Invalid SumUp amount');
    expect(() => majorAmountToDecimalString('ten')).toThrow('Invalid SumUp amount');
  });
});

describe('buildHistoryQuery', () => {
  it('asks for successful payments changed since the timestamp, oldest first', () => {
    expect(buildHistoryQuery('2026-12-01T00:00:00.000Z', 50)).toBe(
      'changes_since=2026-12-01T00%3A00%3A00.000Z&order=ascending&limit=50&statuses%5B%5D=SUCCESSFUL&types%5B%5D=PAYMENT'
    );
  });
});

describe('nextPageQuery', () => {
  it('returns the href of the next link', () => {
    expect(
      nextPageQuery({ links: [{ rel: 'prev', href: 'x=1' }, { rel: 'next', href: 'limit=10&oldest_ref=abc&order=ascending' }] })
    ).toBe('limit=10&oldest_ref=abc&order=ascending');
  });

  it('strips a leading path or question mark', () => {
    expect(nextPageQuery({ links: [{ rel: 'next', href: '?limit=10&oldest_ref=abc' }] })).toBe('limit=10&oldest_ref=abc');
    expect(nextPageQuery({ links: [{ rel: 'next', href: '/v2.1/merchants/M1/transactions/history?oldest_ref=abc' }] })).toBe(
      'oldest_ref=abc'
    );
  });

  it('returns undefined without a next link', () => {
    expect(nextPageQuery({ links: [] })).toBeUndefined();
    expect(nextPageQuery({})).toBeUndefined();
  });
});

describe('describeSumUpError', () => {
  it('reads problem details and the older error shape', () => {
    expect(describeSumUpError(401, '{"title":"Unauthorized","detail":"Unauthorized.","status":401}')).toBe(
      'SumUp rejected the API key: Unauthorized.'
    );
    expect(describeSumUpError(400, '{"message":"Validation error","error_code":"INVALID"}')).toBe(
      'SumUp API request failed with status 400: Validation error (INVALID)'
    );
    expect(describeSumUpError(503, 'gateway down')).toBe('SumUp API request failed with status 503');
  });
});

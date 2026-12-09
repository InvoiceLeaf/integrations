import { describe, expect, it } from 'vitest';
import { decimalString, roundCents, subtractDecimals, sumDecimals } from '../weclapp/amounts.js';

describe('decimalString', () => {
  it('passes weclapp decimal strings through unchanged', () => {
    expect(decimalString('119.00')).toBe('119.00');
    expect(decimalString(' 1695.75 ')).toBe('1695.75');
    expect(decimalString('-13.39')).toBe('-13.39');
    expect(decimalString('0')).toBe('0');
  });

  it('accepts JSON numbers', () => {
    expect(decimalString(226)).toBe('226');
    expect(decimalString(0.5)).toBe('0.5');
  });

  it('returns undefined for missing or non-numeric values', () => {
    expect(decimalString(undefined)).toBeUndefined();
    expect(decimalString(null)).toBeUndefined();
    expect(decimalString('')).toBeUndefined();
    expect(decimalString('n/a')).toBeUndefined();
  });
});

describe('subtractDecimals', () => {
  it('derives the tax of a line from gross and net', () => {
    expect(subtractDecimals('238.00', '200.00')).toBe('38.00');
    expect(subtractDecimals('0.30', '0.10')).toBe('0.20');
    expect(subtractDecimals('100', '119')).toBe('-19.00');
  });

  it('returns undefined when either side is missing', () => {
    expect(subtractDecimals(undefined, '1')).toBeUndefined();
    expect(subtractDecimals('1', 'x')).toBeUndefined();
  });
});

describe('sumDecimals', () => {
  it('sums decimal strings without floating point residue', () => {
    expect(sumDecimals(['0.10', '0.20'])).toBe('0.30');
    expect(sumDecimals(['100.00', '245.5'])).toBe('345.50');
  });

  it('counts missing values as zero', () => {
    expect(sumDecimals([undefined, '12.34', null])).toBe('12.34');
    expect(sumDecimals([])).toBe('0.00');
  });
});

describe('roundCents', () => {
  it('rounds to whole cents', () => {
    expect(roundCents(0.1 + 0.2)).toBe(0.3);
    expect(roundCents(345 - 245.01)).toBe(99.99);
  });
});

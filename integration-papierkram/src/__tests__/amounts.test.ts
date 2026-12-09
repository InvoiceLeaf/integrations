import { describe, expect, it } from 'vitest';
import { parseVatRate, roundCents, toMoney } from '../papierkram/amounts.js';

describe('toMoney', () => {
  it('formats JSON numbers with two decimals', () => {
    expect(toMoney(226)).toBe('226.00');
    expect(toMoney(1695.75)).toBe('1695.75');
    expect(toMoney(-13.39)).toBe('-13.39');
    expect(toMoney(0)).toBe('0.00');
  });

  it('reads decimal strings such as outstanding_amount', () => {
    expect(toMoney('226.0')).toBe('226.00');
    expect(toMoney(' 22611.49 ')).toBe('22611.49');
  });

  it('removes floating point residue', () => {
    expect(toMoney(0.1 + 0.2)).toBe('0.30');
    expect(toMoney(0.7 + 0.1)).toBe('0.80');
  });

  it('returns undefined for missing or non-numeric values', () => {
    expect(toMoney(undefined)).toBeUndefined();
    expect(toMoney(null)).toBeUndefined();
    expect(toMoney('n/a')).toBeUndefined();
    expect(toMoney(Number.NaN)).toBeUndefined();
  });
});

describe('roundCents', () => {
  it('rounds to whole cents', () => {
    expect(roundCents(345 - 145)).toBe(200);
    expect(roundCents(119 - 50.1)).toBe(68.9);
  });
});

describe('parseVatRate', () => {
  it('parses the Papierkram VAT labels', () => {
    expect(parseVatRate('19%')).toBe(19);
    expect(parseVatRate('7%')).toBe(7);
    expect(parseVatRate('0% Ohne USt (Kleinunternehmer)')).toBe(0);
    expect(parseVatRate('5,5%')).toBe(5.5);
  });

  it('returns undefined for labels without a percentage', () => {
    expect(parseVatRate(null)).toBeUndefined();
    expect(parseVatRate('steuerfrei')).toBeUndefined();
  });
});

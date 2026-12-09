import { describe, expect, it } from 'vitest';
import { formatMinorUnits, toDecimalString, toMinorUnits } from '../invoiceninja/money.js';

describe('money helpers', () => {
  it('converts float and string amounts to exact minor units', () => {
    expect(toMinorUnits(119.99, 2)).toBe(11999);
    expect(toMinorUnits('119.00', 2)).toBe(11900);
    expect(toMinorUnits(0.1 + 0.2, 2)).toBe(30);
    expect(toMinorUnits(-12.5, 2)).toBe(-1250);
    expect(toMinorUnits(1500, 0)).toBe(1500);
    expect(toMinorUnits(1.2345, 3)).toBe(1235);
  });

  it('treats missing and malformed amounts as unknown', () => {
    expect(toMinorUnits(undefined, 2)).toBeUndefined();
    expect(toMinorUnits('', 2)).toBeUndefined();
    expect(toMinorUnits('12,50', 2)).toBeUndefined();
    expect(toMinorUnits(Number.NaN, 2)).toBeUndefined();
  });

  it('formats minor units as decimal strings', () => {
    expect(formatMinorUnits(11900, 2)).toBe('119.00');
    expect(formatMinorUnits(5, 2)).toBe('0.05');
    expect(formatMinorUnits(-1250, 2)).toBe('-12.50');
    expect(formatMinorUnits(1500, 0)).toBe('1500');
    expect(formatMinorUnits(1235, 3)).toBe('1.235');
  });

  it('rounds a decimal to the currency precision', () => {
    expect(toDecimalString(119, 2)).toBe('119.00');
    expect(toDecimalString(19.005000001, 2)).toBe('19.01');
    expect(toDecimalString(null, 2)).toBeUndefined();
  });
});

import { firstFinite } from '@invoiceleaf/integration-sdk';

/**
 * Converts a decimal amount (number or decimal string) to an integer count of
 * the currency's smallest unit, so sums and differences stay exact.
 */
export function toMinorUnits(
  value: number | string | null | undefined,
  precision: number
): number | undefined {
  const parsed = firstFinite(value);
  if (parsed === undefined) {
    return undefined;
  }
  return Math.round(parsed * 10 ** precision);
}

/** Formats an integer count of the smallest unit as a decimal string, e.g. 11900 -> "119.00". */
export function formatMinorUnits(units: number, precision: number): string {
  const negative = units < 0;
  const absolute = Math.abs(Math.trunc(units));
  if (precision <= 0) {
    return `${negative ? '-' : ''}${absolute}`;
  }
  const factor = 10 ** precision;
  const major = Math.trunc(absolute / factor);
  const minor = String(absolute % factor).padStart(precision, '0');
  return `${negative ? '-' : ''}${major}.${minor}`;
}

/** Rounds a decimal amount to the currency precision and returns it as a decimal string. */
export function toDecimalString(
  value: number | string | null | undefined,
  precision: number
): string | undefined {
  const units = toMinorUnits(value, precision);
  return units === undefined ? undefined : formatMinorUnits(units, precision);
}

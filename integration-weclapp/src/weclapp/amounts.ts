import { firstFinite } from '@invoiceleaf/integration-sdk';

/** Round to whole cents, avoiding binary floating point residue such as 0.30000000000000004. */
export function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Pass a weclapp decimal (a JSON string such as `"119.00"`) through unchanged,
 * or undefined when it is missing or not a number.
 */
export function decimalString(value: string | number | null | undefined): string | undefined {
  if (firstFinite(value) === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value.trim() : String(value);
}

/** `a - b` as a two-decimal string, or undefined when either is missing. */
export function subtractDecimals(
  a: string | number | null | undefined,
  b: string | number | null | undefined
): string | undefined {
  const left = firstFinite(a);
  const right = firstFinite(b);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  return roundCents(left - right).toFixed(2);
}

/** Sum as a two-decimal string; missing values count as zero. */
export function sumDecimals(values: Array<string | number | null | undefined>): string {
  return roundCents(values.reduce<number>((sum, value) => sum + (firstFinite(value) ?? 0), 0)).toFixed(2);
}

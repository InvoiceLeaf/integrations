import { firstFinite } from '@invoiceleaf/integration-sdk';

/**
 * Billomat's JSON is converted from XML: every value is a string, an empty
 * value is `""`, and a list with one entry arrives as a single object.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A list from Billomat's JSON: an array, a single object, or nothing. */
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value.filter(isRecord) as T[];
  }
  return isRecord(value) ? [value as T] : [];
}

/**
 * A decimal amount as a string, unchanged so no precision is lost, or
 * `undefined` for empty or non-numeric values.
 */
export function toDecimalString(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  if (firstFinite(value) === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value.trim() : String(value);
}

function decimalPlaces(value: string): number {
  const dot = value.indexOf('.');
  return dot < 0 ? 0 : value.length - dot - 1;
}

/** `minuend - subtrahend` for decimal strings, exact to the larger scale (at least 2). */
export function subtractDecimals(minuend: string, subtrahend: string): string {
  const scale = Math.min(Math.max(decimalPlaces(minuend), decimalPlaces(subtrahend), 2), 6);
  const factor = 10 ** scale;
  const difference =
    Math.round((firstFinite(minuend) ?? 0) * factor) - Math.round((firstFinite(subtrahend) ?? 0) * factor);
  return (difference / factor).toFixed(scale);
}

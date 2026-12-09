import { firstFinite } from '@invoiceleaf/integration-sdk';

/**
 * FastBill's JSON sends amounts as numbers or text, IDs as numbers or text,
 * empty dates as "0000-00-00 00:00:00", and lists that may be missing, null
 * or a single object.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A list from FastBill's JSON: an array, a single object, or nothing. */
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value.filter(isRecord) as T[];
  }
  return isRecord(value) ? [value as T] : [];
}

/** An ID or other text value as a trimmed string, or `undefined` when empty. */
export function toText(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  const text = String(value).trim();
  return text === '' ? undefined : text;
}

/**
 * A decimal amount as a string without losing precision, or `undefined` for
 * empty or non-numeric values.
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

/** `a + sign * b` for decimal strings, exact to the larger scale (at least 2). */
function combine(a: string, b: string, sign: 1 | -1): string {
  const scale = Math.min(Math.max(decimalPlaces(a), decimalPlaces(b), 2), 6);
  const factor = 10 ** scale;
  const result = Math.round((firstFinite(a) ?? 0) * factor) + sign * Math.round((firstFinite(b) ?? 0) * factor);
  return (result / factor).toFixed(scale);
}

export function addDecimals(a: string, b: string): string {
  return combine(a, b, 1);
}

export function subtractDecimals(minuend: string, subtrahend: string): string {
  return combine(minuend, subtrahend, -1);
}

/**
 * A FastBill date as YYYY-MM-DD. Accepts "YYYY-MM-DD", "YYYY-MM-DD hh:mm:ss"
 * and the "DD.MM.YYYY" format of payment dates; "0000-00-00" means no date.
 */
export function toFastBillDate(value: unknown): string | undefined {
  const text = toText(value);
  if (!text) {
    return undefined;
  }
  const german = text.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  const date = german ? `${german[3]}-${german[2]}-${german[1]}` : text.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (!date || date.startsWith('0000') || Number.isNaN(Date.parse(date))) {
    return undefined;
  }
  return date;
}

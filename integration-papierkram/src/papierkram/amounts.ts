import { firstFinite } from '@invoiceleaf/integration-sdk';

/** Round to whole cents, avoiding binary floating point residue such as 0.30000000000000004. */
export function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Convert a Papierkram amount (a JSON number such as `226` or a decimal
 * string such as `"226.0"`) to a two-decimal string (`"226.00"`).
 */
export function toMoney(value: number | string | null | undefined): string | undefined {
  const parsed = firstFinite(value);
  return parsed === undefined ? undefined : roundCents(parsed).toFixed(2);
}

/** Parse a Papierkram VAT label such as `"19%"` or `"0% Ohne USt (Kleinunternehmer)"` to a percentage. */
export function parseVatRate(label: string | null | undefined): number | undefined {
  const match = /^\s*(\d+(?:[.,]\d+)?)\s*%/.exec(label ?? '');
  return match ? Number(match[1]!.replace(',', '.')) : undefined;
}

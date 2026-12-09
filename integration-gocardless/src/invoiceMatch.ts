import type { Document, IntegrationContext } from '@invoiceleaf/integration-sdk';
import { firstFinite } from '@invoiceleaf/integration-sdk';

const MAX_CANDIDATES = 5;
const MATCH_LOOKUP_LIMIT = 10;
const WORD_SEPARATORS = /[\s,;:()[\]{}<>"'#|]+/;
const EDGE_PUNCTUATION = /^[.\-/_]+|[.\-/_]+$/g;

/**
 * Collect the words of the given texts that could be invoice numbers: at
 * least three characters and at least one digit. Case-insensitive duplicates
 * are dropped and the list is capped, since every candidate costs a lookup.
 */
export function extractInvoiceNumberCandidates(texts: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const word of text.split(WORD_SEPARATORS)) {
      const candidate = word.replace(EDGE_PUNCTUATION, '');
      if (candidate.length < 3 || candidate.length > 64 || !/\d/.test(candidate)) continue;
      const key = candidate.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate);
      if (candidates.length >= MAX_CANDIDATES) return candidates;
    }
  }
  return candidates;
}

/**
 * An invoice an incoming payment can pay: not a supplier invoice, not
 * cancelled, not fully paid, in the payment's currency.
 */
function isOpenInvoiceIn(document: Document, currency: string): boolean {
  if (document.accountingType === 'PAYABLE') return false;
  if (document.documentStatus === 'CANCELLED') return false;
  if (document.paymentStatus === 'PAID') return false;
  // Money fields arrive as decimal strings ("0.00"); firstFinite reads both forms.
  const amountDue = firstFinite(document.amountDue);
  if (amountDue !== undefined && amountDue <= 0) return false;
  return document.currency?.code?.trim().toUpperCase() === currency.toUpperCase();
}

/**
 * Return the id of the single open InvoiceLeaf invoice whose invoice number
 * equals one of the candidates, or undefined when there is no match or more
 * than one.
 */
export async function findUnambiguousInvoice<TConfig>(
  context: IntegrationContext<TConfig>,
  candidates: string[],
  currency: string
): Promise<string | undefined> {
  const matches = new Set<string>();
  for (const candidate of candidates) {
    const documents = await context.data.listDocuments({ search: candidate, limit: MATCH_LOOKUP_LIMIT });
    const wanted = candidate.toUpperCase();
    for (const document of documents.items) {
      if (document.invoiceId?.trim().toUpperCase() === wanted && isOpenInvoiceIn(document, currency)) {
        matches.add(document.id);
      }
    }
    if (matches.size > 1) {
      return undefined;
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

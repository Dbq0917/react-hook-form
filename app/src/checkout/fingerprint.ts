export type CheckoutFormValues = {
  recipientName: string;
  phone: string;
  address: string;
  amount: number;
};

export const normalizeText = (value: unknown): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Identity fields (Chinese names/addresses, phone-adjacent text) do not
 * rely on whitespace; remove it entirely so spacing typos do not split
 * the same order into two fingerprints.
 */
export const compactText = (value: unknown): string =>
  String(value ?? '').replace(/\s+/g, '');

export const normalizePhone = (value: unknown): string =>
  normalizeText(value).replace(/[^\d+]/g, '');

export const normalizeAmountCents = (amount: unknown): number => {
  const numeric =
    typeof amount === 'number'
      ? amount
      : Number(String(amount ?? '').replace(/[^\d.]/g, ''));

  if (!Number.isFinite(numeric) || numeric < 0) {
    return 0;
  }

  return Math.round(numeric * 100);
};

export const formatAmount = (amountCents: number): string =>
  `¥${(amountCents / 100).toFixed(2)}`;

/**
 * Canonical business identity of an order: the person (name + phone),
 * the amount and the delivery address. Trivial formatting differences
 * (whitespace, phone separators, 299 vs "299.00") collapse to the same
 * key; any real change to amount or address changes the fingerprint.
 */
export const canonicalCheckoutPayload = (values: CheckoutFormValues): string =>
  JSON.stringify({
    name: compactText(values.recipientName),
    phone: normalizePhone(values.phone),
    address: compactText(values.address),
    amountCents: normalizeAmountCents(values.amount),
  });

/**
 * Deterministic synchronous hash (cyrb53) so the dedup key is compact
 * and stable across reloads, tabs and devices sharing the same storage.
 */
export const hashString = (input: string): string => {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;

  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }

  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  const combined = 4294967296 * (2097151 & h2) + (h1 >>> 0);

  return combined.toString(16).padStart(14, '0');
};

export const createCheckoutFingerprint = (values: CheckoutFormValues): string =>
  `ck_${hashString(canonicalCheckoutPayload(values))}`;

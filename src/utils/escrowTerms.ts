import { createHash } from 'node:crypto';
import { parseDecimalToBigInt, bigintToDecimalString } from './money.js';

/**
 * Canonical hash of the escrow terms a seller proposed to a buyer.
 *
 * accept-terms requires the buyer to submit this hash, and the service
 * recomputes it from the order row it locks in the acceptance transaction.
 * A seller re-proposal (setupOrder) bumps Order.escrowTermsVersion, so ANY
 * re-proposal — even one with identical values — produces a different hash
 * and the buyer's in-flight acceptance is refused instead of silently
 * agreeing to terms they never saw. The fiat price/currency snapshot is
 * included too (for legacy orders without a snapshot the listing price is
 * the effective price at accept time), so a price change between "display"
 * and "accept" also invalidates the hash.
 *
 * The buyer's payout destination is deliberately NOT hashed: it is chosen by
 * the buyer at accept time from their own TOTP-preregistered addresses, never
 * dictated by the seller's proposal.
 */
export interface EscrowTerms {
  orderId: string;
  listingId: string;
  network: string | null | undefined;
  asset: string | null | undefined;
  amount: string | null | undefined;
  fiatPrice: string | null | undefined;
  fiatCurrency: string | null | undefined;
  version: number | null | undefined;
}

/** Normalise a decimal to its canonical BigInt string ("10.000" -> "10"). */
function canonicalDecimal(v: string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v);
  try {
    return bigintToDecimalString(parseDecimalToBigInt(s));
  } catch {
    return s;
  }
}

/** 64-char lowercase hex SHA-256 over the canonical terms payload. */
export function escrowTermsHash(t: EscrowTerms): string {
  const payload = [
    'escrow-terms:v1',
    t.orderId ?? '',
    t.listingId ?? '',
    String(t.network ?? ''),
    String(t.asset ?? ''),
    canonicalDecimal(t.amount),
    canonicalDecimal(t.fiatPrice),
    String(t.fiatCurrency ?? '').toUpperCase(),
    String(t.version ?? 0),
  ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** The hash the buyer must submit: over the order row + effective listing price. */
export function orderTermsHash(order: any, listing?: { price?: any; currency?: any } | null): string {
  return escrowTermsHash({
    orderId: order.id,
    listingId: order.listingId,
    network: order.escrowNetwork,
    asset: order.escrowAsset,
    amount: order.expectedCryptoAmount?.toString(),
    fiatPrice: (order.fiatPriceSnapshot ?? listing?.price)?.toString(),
    fiatCurrency: order.fiatCurrency ?? listing?.currency ?? null,
    version: order.escrowTermsVersion,
  });
}

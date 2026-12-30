// Deposit attribution (native assets only):
// 1) Destination address is PER-USER (HD-derived per user; XMR: allocated subaddress),
//    so the address row identifies the account — deposits from different users can
//    never collide even for identical amounts. (Pool deposits go to the shared pool
//    address by design; see (3).)
// 2) Within one user's address, an incoming transfer is matched to an open intent by
//    (network, asset, exact amount, earliest createdAt, unexpired). If two orders of the
//    same seller have the same amount, the credits are fungible — allocating FIFO to the
//    earliest open intent is economically identical and deterministic; the txHash is
//    unique per intent (DepositIntent @@unique(network,txHash) + ledger idempotency),
//    so a single deposit can never credit two intents.
// 3) Pool (mixer) deposits to the shared pool address match each intent's
//    UNIQUE tagged exact amount (denomination + micro-offset assigned at
//    intent creation). FIFO-by-denomination among strangers is NOT safe:
//    opening an intent is free, so the earliest open intent for a
//    denomination must never collect another depositor's payment.
import { parseDecimalToBigInt } from './money.js';

export const AMOUNT_TIERS = ['10', '100', '1000'] as const;

export interface OpenIntentLike { id: string; userId: string; orderId?: string|null; network: string; asset: string; expectedAmount?: unknown; status: string; createdAt?: Date|string; kind?: string|null; expiresAt?: Date|string|null; }

export function amountsEqual(a: string, b: string): boolean { try { return parseDecimalToBigInt(a) === parseDecimalToBigInt(b); } catch { return false; } }

export function matchIncoming(intents: OpenIntentLike[], args: { network: string; asset: string; receivedAmount: string; toAddress: string; addressOwnerUserId: string; intendedOrderId?: string|null }): OpenIntentLike | null {
  const now = Date.now();
  // addressOwnerUserId '' = shared-address (pool) mode: match across users by exact amount (unique per intent via tagged offsets); caller guarantees destination is the shared pool wallet.
  const open = intents.filter((i) => (!args.addressOwnerUserId || i.userId === args.addressOwnerUserId) && i.network === args.network && i.asset === args.asset && (i.status === 'PENDING' || i.status === 'CONFIRMING') && (!i.expiresAt || new Date(i.expiresAt as any).getTime() > now));
  // 0) EXPLICIT order intent: only an intent the caller bound to a specific
  // order (created by setupOrder for that order, or a webhook/job payload
  // carrying orderId) may fund escrow. Amount coincidence NEVER attributes
  // a deposit to an order -- a 1 ETH top-up while a 1 ETH order waits is a
  // top-up, not escrow, and must credit available balance only.
  if (args.intendedOrderId) {
    const bound = open.filter((i) => !!i.orderId && String(i.orderId) === String(args.intendedOrderId));
    if (bound.length) { bound.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return bound[0] as OpenIntentLike; }
    return null; // caller explicitly targeted an order with no open intent: never fall through to guesses
  }
  // 1) No explicit order context (scanner/webhook without orderId): order
  // intents are NOT eligible by amount. Escrow funding happens only via
  // setupOrder's intent + an explicit orderId (webhook/processVerifiedDeposit
  // path), so scanner-attributed deposits always land as top-ups/pool credits.
  // (order intents intentionally excluded here -- see step 0/1 above)
  void 0;
  // 2) Exact pool denomination (never a free-amount top-up).
  const poolExact = open.filter((i) => i.kind === 'POOL' && !i.orderId && i.expectedAmount != null && amountsEqual(String(i.expectedAmount), args.receivedAmount));
  if (poolExact.length >= 1) { poolExact.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return poolExact[0] as OpenIntentLike; }
  // 3) Any open top-up intent for this user/network/asset (accepts any amount). Pool intents are excluded.
  const topups = open.filter((i) => !i.orderId && i.kind !== 'POOL');
  if (topups.length >= 1) { topups.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return topups[0] as OpenIntentLike; }
  return null;
}

export function isTierAmount(amount: string): boolean { return (AMOUNT_TIERS as readonly string[]).includes(amount.replace(/\.?0+$/, '') || '0') || amountsEqual(amount, '10') || amountsEqual(amount, '100') || amountsEqual(amount, '1000'); }

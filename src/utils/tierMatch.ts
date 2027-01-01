// Deposit attribution (native assets only):
// 1) Destination address is PER-USER (HD-derived per user; XMR: allocated subaddress),
//    so the address row identifies the account — deposits from different users can
//    never collide even for identical amounts. (Pool deposits go to the shared pool
//    address by design; see (4).)
// 2) Within one user's address, an incoming transfer is matched to an open intent:
//    a) EXPLICIT order context (intendedOrderId from a webhook/job payload):
//       ONLY the intent bound to that order, else null — never fall through to
//       guesses (a top-up that coincides with an order amount is not escrow
//       when the caller explicitly targeted a different order).
//    b) ORDER-BOUND intents (orderId != null) whose expectedAmount equals the
//       received amount EXACTLY, earliest createdAt first. The deposit scanner
//       and watcher have no orderId, so an automatically scanned escrow deposit
//       to the seller's deposit address MUST lock escrow here instead of being
//       credited as an ordinary top-up. Same-amount orders are fungible: FIFO to
//       the earliest open one is deterministic, and the txHash is unique per
//       intent (DepositIntent @@unique(network,txHash) + ledger idempotency), so
//       one deposit can never credit or lock two intents.
// 3) Plain TOP-UP intents (orderId null, kind != POOL) accept any amount.
// 4) Pool (mixer) deposits to the shared pool address match each intent's
//    UNIQUE tagged exact amount (denomination + fee + capped tag assigned at
//    intent creation). FIFO-by-denomination among strangers is NOT safe:
//    opening an intent is free, so the earliest open intent for a
//    denomination must never collect another depositor's payment.
import { parseDecimalToBigInt } from './money.js';


export interface OpenIntentLike { id: string; userId: string; orderId?: string|null; network: string; asset: string; expectedAmount?: unknown; status: string; createdAt?: Date|string; kind?: string|null; expiresAt?: Date|string|null; }

export function amountsEqual(a: string, b: string): boolean { try { return parseDecimalToBigInt(a) === parseDecimalToBigInt(b); } catch { return false; } }

export function matchIncoming(intents: OpenIntentLike[], args: { network: string; asset: string; receivedAmount: string; toAddress: string; addressOwnerUserId: string; intendedOrderId?: string|null }): OpenIntentLike | null {
  const now = Date.now();
  // addressOwnerUserId '' = shared-address (pool) mode: match across users by exact amount (unique per intent via tagged offsets); caller guarantees destination is the shared pool wallet.
  const open = intents.filter((i) => (!args.addressOwnerUserId || i.userId === args.addressOwnerUserId) && i.network === args.network && i.asset === args.asset && (i.status === 'PENDING' || i.status === 'CONFIRMING') && (!i.expiresAt || new Date(i.expiresAt as any).getTime() > now));
  // 0) EXPLICIT order intent: only an intent bound to the specific order the
  // caller targeted (webhook/job payload carrying orderId) may fund escrow.
  // No fall-through to amount guesses when the caller named an order.
  if (args.intendedOrderId) {
    const bound = open.filter((i) => !!i.orderId && String(i.orderId) === String(args.intendedOrderId));
    if (bound.length) { bound.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return bound[0] as OpenIntentLike; }
    return null; // caller explicitly targeted an order with no open intent: never fall through to guesses
  }
  // 1) No explicit order context (automatic scanner/webhook without orderId):
  // match an open ORDER-BOUND intent whose expected amount equals the received
  // amount exactly (FIFO). This is the seller's escrow deposit landing on
  // their per-user deposit address: route it to processVerifiedDeposit so the
  // order locks (or records confirming/underpaid/late) instead of crediting a
  // plain top-up. Only per-user addresses can own order intents; the shared
  // pool address (addressOwnerUserId '') never matches order intents.
  if (args.addressOwnerUserId) {
    const orders = open.filter((i) => i.kind !== 'POOL' && !!i.orderId && i.expectedAmount != null && amountsEqual(String(i.expectedAmount), args.receivedAmount));
    if (orders.length) { orders.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return orders[0] as OpenIntentLike; }
  }
  // 2) Exact pool denomination (never a free-amount top-up).
  const poolExact = open.filter((i) => i.kind === 'POOL' && !i.orderId && i.expectedAmount != null && amountsEqual(String(i.expectedAmount), args.receivedAmount));
  if (poolExact.length >= 1) { poolExact.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return poolExact[0] as OpenIntentLike; }
  // 3) Any open plain top-up intent for this user/network/asset (accepts any amount). Order-bound and pool intents are excluded.
  const topups = open.filter((i) => !i.orderId && i.kind !== 'POOL');
  if (topups.length >= 1) { topups.sort((x, y) => String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''))); return topups[0] as OpenIntentLike; }
  return null;
}

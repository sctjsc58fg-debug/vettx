import { Role, Prisma } from '@prisma/client';

/** Max nested rows embedded per batch/epoch in STAFF LIST views. Full member
 * rows are served by the paginated detail endpoints (…/withdrawals, …/payouts);
 * list views must never embed an unbounded relation (F4). */
export const STAFF_LIST_NESTED_CAP = 25;
/** Selective column sets for staff queries: exactly what the serializers below
 * consume — never unbounded relation includes / full-row fetches. */
export const STAFF_WITHDRAWAL_SELECT = {
  id: true, userId: true, walletAccountId: true, network: true, asset: true,
  amount: true, toAddress: true, status: true, mixed: true, txHash: true,
  batchId: true, failureReason: true, idempotencyKey: true, ledgerRef: true,
  broadcastClaimedAt: true, broadcastAttempts: true, privacyMode: true,
  privacyReleaseAt: true, createdAt: true, updatedAt: true,
} satisfies Prisma.WithdrawalSelect;
export const STAFF_POOL_PAYOUT_SELECT = {
  id: true, userId: true, network: true, asset: true, denomination: true,
  toAddress: true, status: true, txHash: true, queuedAt: true,
  broadcastAt: true, createdAt: true, notBeforeAt: true, batchId: true,
  orderId: true, withdrawalId: true,
} satisfies Prisma.PoolPayoutSelect;

/**
 * Staff/admin response serializers — THE redaction boundary.
 *
 * Rule: ADMIN sees/do everything operational except fields that must never
 * leave the server at all (password hashes, TOTP secrets, recovery codes,
 * bank-detail ciphertext/plaintext — stripped for every role, admin included).
 * MODERATOR (staff) sees operational data only: payout destinations are
 * masked and linkage fields (shuffleSeed) are dropped. Fiat/bank details are
 * exchanged off-platform (the platform only locks crypto until the seller
 * confirms fiat receipt), so NO role ever receives raw/decrypted payment
 * details from this API — there is no payment-details endpoint or model.
 *
 * Every serializer here is an explicit ALLOWLIST: never spread a Prisma row
 * into a response. Adding a sensitive column to a model must not silently
 * widen what staff endpoints return.
 */
export type StaffActor = { id: string; role: Role };
export const isAdmin = (a: StaffActor | null | undefined): boolean => !!a && a.role === Role.ADMIN;

/** Decimal-safe stringifier: serializers must never 500 on a missing/legacy
 * amount field (admin included) — null stays null, everything else String(). */
function decStr(v: { toString(): string } | string | number | null | undefined): string | null {
  return v == null ? null : String(v);
}

/** Mask a destination address for non-admin staff: keeps only a short prefix/suffix for ops correlation. */
export function maskAddress(address: string | null | undefined): string | null {
  if (!address) return address ?? null;
  const a = String(address);
  if (a.length <= 12) return '••••';
  return a.slice(0, 6) + '…' + a.slice(-4);
}

type WithdrawalRow = {
  id: string; userId: string; walletAccountId: string; network: unknown; asset: unknown;
  amount: { toString(): string }; toAddress: string; status: string; mixed?: boolean;
  txHash: string | null; batchId: string | null; failureReason: string | null;
  idempotencyKey: string; ledgerRef: string | null;
  broadcastClaimedAt?: Date | null; broadcastAttempts?: number; privacyMode?: boolean; privacyReleaseAt?: Date | null;
  createdAt: Date; updatedAt: Date;
};

/** Withdrawal as a staff endpoint may show it. Admin: full operational fields. Moderator: masked dest, no keys/refs/linkage. */
export function serializeWithdrawalForStaff(w: WithdrawalRow, actor: StaffActor) {
  const base = {
    id: w.id,
    network: w.network,
    asset: w.asset,
    amount: decStr(w.amount),
    status: w.status,
    mixed: w.mixed ?? false,
    txHash: w.txHash ?? null,
    batchId: w.batchId ?? null,
    failureReason: w.failureReason ?? null,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
  if (isAdmin(actor)) {
    return {
      ...base,
      userId: w.userId,
      walletAccountId: w.walletAccountId,
      toAddress: w.toAddress,
      idempotencyKey: w.idempotencyKey,
      ledgerRef: w.ledgerRef ?? null,
      broadcastClaimedAt: w.broadcastClaimedAt ?? null,
      broadcastAttempts: w.broadcastAttempts ?? 0,
      privacyMode: w.privacyMode ?? false,
      privacyReleaseAt: w.privacyReleaseAt ?? null,
    };
  }
  return { ...base, toAddressMasked: maskAddress(w.toAddress), toAddress: null };
}

type SettlementBatchRow = {
  id: string; network: unknown; asset: unknown; status: string;
  totalAmount: { toString(): string }; itemCount: number; payoutTxHash: string | null;
  memo: string | null; createdAt: Date; updatedAt: Date;
  withdrawals?: WithdrawalRow[];
};

export function serializeSettlementBatchForStaff(b: SettlementBatchRow, actor: StaffActor) {
  return {
    id: b.id,
    network: b.network,
    asset: b.asset,
    status: b.status,
    totalAmount: decStr(b.totalAmount),
    itemCount: b.itemCount,
    payoutTxHash: b.payoutTxHash ?? null,
    memo: b.memo ?? null,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    withdrawals: (b.withdrawals ?? []).map((w) => serializeWithdrawalForStaff(w, actor)),
    // List views cap the nested rows; flag truncation so staff know to page
    // the detail endpoint instead of mistaking the preview for the full batch.
    withdrawalsTruncated: (b.withdrawals ?? []).length < b.itemCount,
  };
}

type PoolPayoutRow = {
  id: string; userId: string; network: unknown; asset: unknown;
  denomination: { toString(): string }; toAddress: string; status: string;
  txHash: string | null; queuedAt: Date; broadcastAt: Date | null; createdAt: Date;
  notBeforeAt?: Date | null; batchId?: string | null; orderId?: string | null; withdrawalId?: string | null;
};

/** Pool payout for staff batch views (epochs). Same admin/moderator split as withdrawals. */
export function serializePoolPayoutForStaff(p: PoolPayoutRow, actor: StaffActor) {
  const base = {
    id: p.id,
    network: p.network,
    asset: p.asset,
    denomination: decStr(p.denomination),
    status: p.status,
    txHash: p.txHash ?? null,
    queuedAt: p.queuedAt,
    broadcastAt: p.broadcastAt ?? null,
    createdAt: p.createdAt,
    notBeforeAt: p.notBeforeAt ?? null,
  };
  if (isAdmin(actor)) {
    return {
      ...base,
      userId: p.userId,
      toAddress: p.toAddress,
      batchId: p.batchId ?? null,
      orderId: p.orderId ?? null,
      withdrawalId: p.withdrawalId ?? null,
    };
  }
  return { ...base, toAddressMasked: maskAddress(p.toAddress), toAddress: null };
}

type MixerBatchRow = {
  id: string; network: unknown; asset: unknown; status: string;
  totalAmount: { toString(): string }; itemCount: number; shuffleSeed: string;
  memo: string | null; createdAt: Date; updatedAt: Date;
  payouts?: PoolPayoutRow[];
};

/** Mixer epoch view. The shuffleSeed is admin-only (it links payout order to inputs); moderators never receive it. */
export function serializeMixerBatchForStaff(b: MixerBatchRow, actor: StaffActor) {
  return {
    id: b.id,
    network: b.network,
    asset: b.asset,
    status: b.status,
    totalAmount: decStr(b.totalAmount),
    itemCount: b.itemCount,
    ...(isAdmin(actor) ? { shuffleSeed: b.shuffleSeed } : {}),
    memo: b.memo ?? null,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    payouts: (b.payouts ?? []).map((p) => serializePoolPayoutForStaff(p, actor)),
    payoutsTruncated: (b.payouts ?? []).length < b.itemCount,
  };
}

// No payment-details serializer: bank/IBAN/fiat details are never custodied
// by the platform (off-platform exchange), so no role can receive them here.

/**
 * Hard denylist applied as a final sweep on any staff-facing payload built
 * outside the serializers above: strips secret-bearing keys wherever they
 * appear (nested included). This is belt-and-braces — serializers are the
 * primary boundary; this catches future spread-return regressions.
 * Two tiers: credential/payment-secret keys are stripped for EVERY role
 * (admin included — admins see all operational data, never another user's
 * password hash, TOTP secret, recovery codes, or bank-detail ciphertext /
 * plaintext); linkage keys (shuffleSeed) are stripped for non-admins only.
 * (Previously admin bypassed the sweep entirely, and plaintext
 * accountNumber/iban were not listed at all.)
 */
const ALWAYS_FORBIDDEN_STAFF_KEYS = new Set([
  'passwordHash', 'totpSecretEnc', 'totpSecret', 'otpauthUrl', 'recoveryCodes', 'codeHash',
  'accountNumber', 'iban', 'accountNumberEnc', 'ibanEnc', 'auditEnc',
  'walletMasterSecret', 'webhookSecret', 'refreshToken', 'tokenHash', 'token',
  'secret', 'mnemonic', 'privateKey', 'signingKey',
]);
const MODERATOR_FORBIDDEN_STAFF_KEYS = new Set(['shuffleSeed']);
export function stripForbiddenStaffFields<T>(value: T, actor?: StaffActor | null): T {
  const admin = isAdmin(actor);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'bigint') return v.toString(); // JSON cannot serialize BigInt (would 500 the response)
    if (v && typeof v === 'object') {
      if (v instanceof Date) return v;
      // Prisma Decimal & friends: stringify instead of mangling internals
      // via Object.entries (previously corrupted amounts on this path).
      if ((v as { constructor?: { name?: string } }).constructor?.name === 'Decimal') return String(v);
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v; // class instances pass through untouched
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (ALWAYS_FORBIDDEN_STAFF_KEYS.has(k)) continue;
        if (!admin && MODERATOR_FORBIDDEN_STAFF_KEYS.has(k)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}


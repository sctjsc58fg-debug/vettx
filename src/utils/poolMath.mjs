// Fixed-denomination pool helpers. No floats. Imported by the service and by node:test.
export const SCALE = 10n ** 18n;
const CREDIT = new Set(['DEPOSIT_CREDIT', 'ESCROW_RELEASE', 'ESCROW_REFUND']);

export function parseDecimalToBigInt(v) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) throw new Error('Invalid decimal: ' + v);
  const neg = m[1] === '-';
  const whole = BigInt(m[2]);
  const frac = ((m[3] ?? '') + '000000000000000000').slice(0, 18);
  const out = whole * SCALE + BigInt(frac || '0');
  return neg ? -out : out;
}
export function bigintToDecimalString(v) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const w = a / SCALE;
  const f = (a % SCALE).toString().padStart(18, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + w.toString() + (f ? '.' + f : '');
}
export function meetsExpected(received, expected) { return parseDecimalToBigInt(received) >= parseDecimalToBigInt(expected); }
export function isBelow(received, expected) { return parseDecimalToBigInt(received) < parseDecimalToBigInt(expected); }
export function feeAmount(amount, bps) { if (bps <= 0) return '0'; const a = parseDecimalToBigInt(amount); return bigintToDecimalString((a * BigInt(bps)) / 10000n); }
export function canonicalAmount(amount) {
  return bigintToDecimalString(parseDecimalToBigInt(amount));
}
export function amountsEqual(a, b) {
  try { return parseDecimalToBigInt(a) === parseDecimalToBigInt(b); } catch { return false; }
}
export function isListedDenomination(amount, list) {
  let canon;
  try { canon = canonicalAmount(amount); } catch { return false; }
  return list.some((d) => canonicalAmount(d) === canon);
}
export function poolAccount(network, asset, amount) {
  return 'pool:' + network + ':' + asset + ':' + canonicalAmount(amount);
}

/** Fisher-Yates. Same seed => same permutation. Never drops or duplicates ids. */
export function shuffleIds(ids, seed) {
  const out = ids.slice();
  const bytes = seed instanceof Uint8Array ? seed : Buffer.from(seed);
  if (bytes.length < 1) throw new Error('shuffle seed required');
  for (let i = out.length - 1; i > 0; i--) {
    const b0 = bytes[i % bytes.length];
    const b1 = bytes[(i * 3 + 1) % bytes.length];
    const b2 = bytes[(i * 7 + 2) % bytes.length];
    const n = (b0 + (b1 << 8) + (b2 << 16)) >>> 0;
    const j = n % (i + 1);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/**
 * Sum both account and counterAccount sides the same way walletBalance does:
 * credit entry types add, every other type subtracts.
 */
export function ledgerBalance(rows, account) {
  let bal = 0n;
  for (const r of rows) {
    if (r.account !== account) continue; // account-side ONLY (see ledger.ts)
    const a = parseDecimalToBigInt(String(r.amount));
    if (CREDIT.has(r.entryType)) bal += a;
    else bal -= a;
  }
  return bal;
}

/**
 * Platform fee on a successful order: tiered 1%-2% by order fiat value.
 *   fiat value < 100      -> 2.00% (200 bps)
 *   100 <= fiat value < 1000 -> 1.50% (150 bps)
 *   fiat value >= 1000    -> 1.00% (100 bps)
 * FAIL CLOSED on a missing snapshot (never treats the crypto amount as USD).
 */
export function platformFeeTierBps(fiatValue) {
  const v = parseDecimalToBigInt(String(fiatValue));
  if (v <= 0n) throw new Error('platformFeeTierBps: fiat value must be positive (missing fiatPriceSnapshot); refusing to guess a USD tier from the crypto amount');
  if (v < 100n * SCALE) return 200;
  if (v < 1000n * SCALE) return 150;
  return 100;
}
export function tieredFeeAmount(grossCryptoAmount, fiatValue) {
  if (fiatValue == null || String(fiatValue).trim() === '') {
    throw new Error('tieredFeeAmount: no fiat value (fiatPriceSnapshot missing on order); refusing to treat the crypto amount as USD');
  }
  return feeAmount(String(grossCryptoAmount), platformFeeTierBps(String(fiatValue)));
}
/** Gas reserve helpers (shared by escrow and pool paths). */
export function gasReserveFor(asset, envLike) {
  const raw = envLike['GAS_RESERVE_' + asset] ?? envLike['GAS_RESERVE_DEFAULT'] ?? '0';
  try { const v = parseDecimalToBigInt(String(raw)); return v > 0n ? v : 0n; } catch { return 0n; }
}
/** Per-part sweep gas reserve. */
export function sweepGasReserveFor(asset, envLike) { return gasReserveFor(asset, envLike); }
export function poolSweepGasReserveFor(asset, envLike) { return gasReserveFor(asset, envLike); }
export function canAffordWithGas(balance, amount, reserve) { return balance >= amount + reserve; }
export function spendableAfterGas(balance, reserve) { const v = balance - reserve; return v > 0n ? v : 0n; }
/**
 * Pool network fee.
 * Explicit per-note fee charged on top of the fixed denomination at pool
 * entry; funds the hot wallet's payout gas so payouts always send the FULL
 * denomination. Pool deposits ask for denomination + fee + tag; balance
 * funded entries debit denomination + fee and sweep denomination + fee.
 */
export const DEFAULT_POOL_NETWORK_FEES = {
  BTC: '0.00001',
  ETH: '0.0001',
  BNB: '0.0001',
  SOL: '0.0005',
  TRX: '0.3',
  XRP: '0.001',
  XMR: '0.0001',
};
export function defaultPoolNetworkFee(asset) {
  const raw = DEFAULT_POOL_NETWORK_FEES[String(asset)] ?? '0';
  try { const v = parseDecimalToBigInt(raw); return v > 0n ? v : 0n; } catch { return 0n; }
}
export function poolNetworkFeeFor(asset, envLike) {
  const raw = envLike['POOL_NETWORK_FEE_' + asset] ?? envLike['POOL_NETWORK_FEE_DEFAULT'];
  if (raw === undefined || String(raw).trim() === '') return defaultPoolNetworkFee(asset);
  try { const v = parseDecimalToBigInt(String(raw)); return v > 0n ? v : 0n; } catch { return 0n; }
}
/**
 * Usable tag slots for a direct pool deposit once the explicit network fee is
 * reserved inside the capped tag window: candidates are
 *   denomination + fee + k*step,  k = 1..slots,
 * and the returned slot count guarantees fee + k*step < window (offset stays
 * strictly inside [0, window) so the resolver's window check holds and the ask
 * can never spill toward the next tier). Returns 0n when the configured fee
 * leaves no room for at least one tagged slot.
 */
export function poolUsableTagSlots(denominations, asset, fee = 0n) {
  const win = poolTagWindow(denominations);
  const step = poolTagStep(asset);
  if (win == null || step == null || step <= 0n) return 0n;
  const feeBig = typeof fee === 'bigint' ? fee : (() => { try { return parseDecimalToBigInt(String(fee)); } catch { return 0n; } })();
  if (feeBig < 0n) return 0n;
  const usable = win - feeBig;
  if (usable <= step) return 0n;
  return (usable - step) / step;
}

/** Debit one exact denomination. Returns null when the pool would go negative. */
/**
 * Pool deposit tag (the uniqueness offset added to a denomination so two
 * open intents on the shared pool address never share an exact amount).
 *
 * The tag is scaled to the ASSET and CAPPED: the window is 1/10 of the
 * smallest listed denomination for that network+asset, regardless of how
 * many intents have ever been created. It is NOT a fixed <1 whole coin
 * (the old k * 10^12 scheme): with denominations as small as 0.001 BTC a
 * counter k of ~1000 already asked the depositor for ~0.002 BTC for a
 * 0.001 BTC note, and k grows with every intent anyone creates.
 * Windows: BTC 0.0001, ETH/BNB 0.001, SOL/XMR 0.01, TRX/XRP 1.
 * The tag step is one on-chain atomic unit (see poolTagStep), so the
 * number of distinct tags in the window is window/step (BTC: 10,000).
 * Callers wrap their sequence into that slot count and fail closed when
 * every slot is held by an open intent instead of growing the tag.
 *
 * @deprecated Legacy <1-whole-unit bound, kept only for reference; the
 * resolver and intent creation now use poolTagWindow(denominations).
 */
export const POOL_TAG_WINDOW = 10n ** 18n;
/** Tag window (scaled bigint) for a denomination list: smallest tier / 10. */
export function poolTagWindow(denominations) {
  const bigs = (denominations ?? []).map((d) => { try { return parseDecimalToBigInt(d); } catch { return null; } }).filter((b) => b != null && b > 0n);
  if (!bigs.length) return null;
  const smallest = bigs.reduce((a, b) => (b < a ? b : a));
  return smallest / 10n;
}
/** One atomic on-chain unit per asset, at 10^18 scale (BTC sat, ETH wei, SOL lamport, TRX sun, XRP drop, XMR piconero). */
const ATOMIC_STEP = {
  BTC: 10n ** 10n, // 1e-8
  ETH: 1n, // wei
  BNB: 1n, // wei
  SOL: 10n ** 9n, // 1e-9
  TRX: 10n ** 12n, // 1e-6
  XRP: 10n ** 12n, // 1e-6
  XMR: 10n ** 6n, // 1e-12
};
export function poolTagStep(asset) {
  return ATOMIC_STEP[String(asset)] ?? null;
}
/** Number of distinct tag slots in the window at one atomic unit per step. */
export function poolTagSlots(denominations, asset) {
  const win = poolTagWindow(denominations);
  const step = poolTagStep(asset);
  if (win == null || step == null || step <= 0n) return 0n;
  return win / step;
}
/**
 * Resolve the canonical denomination for a POOL deposit of received against
 * intent: { denomination, expectedAmount }. The minted note's denomination
 * comes from the intent, NEVER from the first configured denomination within
 * 1 unit below the received amount: when denominations sit <1 apart (BTC
 * 0.001/0.01/0.1, ETH 0.01/0.1/1, SOL/BNB/XMR 0.1/1/10) a 0.1 BTC tagged deposit
 * also lies within 1 unit above 0.001, so first-match minted 0.001 for 0.1.
 * 1) Stored intent.denomination (authoritative): tagged amount must equal
 *    expectedAmount, lie in [denomination, denomination+window) where the
 *    window is the capped asset-scaled tag window, and be listed.
 * 2) Legacy (no stored denomination): unique listed denomination in window;
 *    ambiguous legacy intents fail closed (null) instead of guessing.
 */
export function resolvePoolDenomination(intent, receivedAmount, denominations) {
  if (!intent) return null;
  let received;
  try { received = parseDecimalToBigInt(receivedAmount); } catch { return null; }
  const listed = (denominations ?? []).map((d) => { try { return { raw: String(d), big: parseDecimalToBigInt(d) }; } catch { return null; } }).filter(Boolean);
  const listedBig = new Set(listed.map((d) => d.big.toString()));
  // Capped, asset-scaled tag window (smallest tier / 10). An offset at or
  // beyond it is NOT one of our tags -- e.g. a 0.001 BTC intent whose old
  // unbounded counter had pushed the ask to ~0.002 BTC can no longer be
  // credited as that note; open intents created under the old scheme fail
  // closed here instead of minting against an inflated ask.
  const window = poolTagWindow(denominations);
  const exp = intent.expectedAmount != null ? String(intent.expectedAmount) : null;
  if (exp != null) {
    let expBig;
    try { expBig = parseDecimalToBigInt(exp); } catch { return null; }
    if (expBig !== received) return null;
  }
  const stored = intent.denomination != null ? String(intent.denomination) : null;
  if (stored) {
    let denomBig;
    try { denomBig = parseDecimalToBigInt(stored); } catch { return null; }
    const offset = received - denomBig;
    if (offset < 0n) return null;
    if (window != null ? offset >= window : offset >= POOL_TAG_WINDOW) return null;
    if (listed.length && !listedBig.has(denomBig.toString())) return null;
    return { denomination: bigintToDecimalString(denomBig), expectedAmount: exp };
  }
  if (!listed.length || window == null || exp == null) return null;
  const fits = listed.filter((d) => received >= d.big && received - d.big < window);
  if (fits.length !== 1) return null;
  return { denomination: fits[0].raw, expectedAmount: exp };
}

/**
 * Privacy-mode helpers (pure, node:test). Monero is EXEMPT: XMR already
 * gives sender/receiver unlinkability (ring signatures, stealth/one-time
 * addresses, RingCT), so a fresh address or random hold adds nothing there
 * and only delays funds. Every other network is pseudonymous, so timing
 * and amount correlation are real link vectors this opt-in addresses.
 */
export function isPrivacyExempt(network, asset) {
  return String(network) === 'MONERO' || String(asset) === 'XMR';
}
/** Distinct-user count: two parts from one user count ONCE toward an epoch. */
export function distinctUsers(userIds) {
  return new Set((userIds ?? []).map((u) => String(u))).size;
}
/** Random delay in [minSec, maxSec] (inclusive) from a supplied rng in [0,1). */
export function privacyDelaySec(minSec, maxSec, rng) {
  const lo = Math.max(0, Math.floor(Number(minSec) || 0));
  const hi = Math.max(lo, Math.floor(Number(maxSec) || lo));
  const r = rng == null ? Math.random() : Number(rng);
  const frac = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0;
  return lo + Math.floor(frac * (hi - lo + 1));
}
/**
 * Amount-tier bucket for fresh-address derivation: same tier reuses its
 * address index, different tiers NEVER share one, so an observer cannot
 * link a small deposit address to a large withdrawal via address reuse.
 * Tier = index of the denomination in the sorted denomination list
 * (for top-ups without a denomination, bucket by magnitude: 0 for <1,
 * else floor(log10(amount)) capped at 18).
 */
export function amountTierIndex(amount, denominations) {
  let big;
  try { big = parseDecimalToBigInt(String(amount)); } catch { return 0; }
  if (big <= 0n) return 0;
  if (Array.isArray(denominations) && denominations.length) {
    let best = -1;
    for (let i = 0; i < denominations.length; i++) {
      let d; try { d = parseDecimalToBigInt(String(denominations[i])); } catch { continue; }
      if (d <= big) best = i;
    }
    if (best >= 0) return best;
  }
  const whole = big / (10n ** 18n);
  if (whole < 1n) return 0;
  let tier = 0; let v = whole;
  while (v >= 10n) { tier++; v /= 10n; }
  return Math.min(18, tier + 1);
}

export function debitExact(balance, denomination) {
  const d = parseDecimalToBigInt(denomination);
  if (d <= 0n) return null;
  if (balance < d) return null;
  return balance - d;
}

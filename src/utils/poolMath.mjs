// Fixed-denomination pool helpers. No floats. Imported by the service and by node:test.
const SCALE = 10n ** 18n;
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

/** In-memory mirror of UPDATE ... WHERE status='UNSPENT'. Exactly one caller wins. */
export function claimUnspent(note) {
  if (!note || note.status !== 'UNSPENT') return false;
  note.status = 'SPENT';
  return true;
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

/** Debit one exact denomination. Returns null when the pool would go negative. */
export function debitExact(balance, denomination) {
  const d = parseDecimalToBigInt(denomination);
  if (d <= 0n) return null;
  if (balance < d) return null;
  return balance - d;
}

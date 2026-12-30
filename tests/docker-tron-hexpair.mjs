// Encode a base58check T... address to its 41-prefixed hex form.
// Usage: node hexpair.mjs <tAddress>   -> prints 41<40hex>
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let zeros = 0; while (zeros < s.length && s[zeros] === ALPHABET[0]) zeros++;
  let n = 0n;
  for (const ch of s) { const i = ALPHABET.indexOf(ch); if (i < 0) throw new Error('bad base58 char ' + ch); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  return Buffer.concat([Buffer.alloc(zeros), body]);
}
const addr = process.argv[2];
if (!addr) { console.error('usage: hexpair <T...>'); process.exit(2); }
const raw = b58decode(addr.trim());
if (raw.length !== 25) { console.error('bad length ' + raw.length + ' for ' + addr); process.exit(2); }
console.log(raw.subarray(0, 21).toString('hex'));

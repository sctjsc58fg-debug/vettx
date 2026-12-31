// XRP wallet construction from a raw secp256k1 private key.
//
// XRPL secp256k1 keys are encoded as '00' || 32-byte-private-key (hex), and
// xrpl.js Wallet(publicKeyHex, privateKeyHex) builds the wallet directly
// from them. NEVER use Wallet.fromEntropy(privateKeyBuffer) here: it
// expects a 16-byte seed (a 32-byte key throws), treats the input as seed
// entropy rather than the key itself, and derives a different
// keypair/address than the deposit address in utils/address.ts
// (m/44'/144'/0'/0/<idx> -> xrpAddressFromPubkey). Verified against
// xrpl 5.x: fromEntropy on the same bytes yields a different r-address
// (and throws outright at 32 bytes), while the constructor below yields
// exactly the deposit-side address and signs/verifies correctly.
import * as secpPkg from 'tiny-secp256k1';
import * as xrplPkg from 'xrpl';

const secp = (secpPkg && secpPkg.pointFromScalar) ? secpPkg : (secpPkg && secpPkg.default) || secpPkg;
const Wallet = (xrplPkg && xrplPkg.Wallet) ? xrplPkg.Wallet : (xrplPkg && xrplPkg.default && xrplPkg.default.Wallet) || xrplPkg;

function xrpError(message) {
  const e = new Error(message);
  e.code = 'UNSUPPORTED'; // definite pre-broadcast refusal: nothing was sent
  return e;
}

/**
 * Build + validate an xrpl Wallet from the raw 32-byte secp256k1 key.
 * Throws (code UNSUPPORTED, i.e. proven-not-sent) on a bad-length key, an
 * invalid scalar, a pubkey mismatch, or - when expectedAccount is given -
 * a classic-address mismatch, so signing can never silently spend from a
 * different account than the deposit address that was credited.
 */
export function xrpWalletFromPrivateKey(privateKey, expectedAccount) {
  const key = Buffer.from(privateKey ?? []);
  if (key.length !== 32) throw xrpError('XRP private key must be exactly 32 bytes (got ' + key.length + ')');
  let pub;
  try { pub = secp.pointFromScalar(key, true); } catch { throw xrpError('XRP private key is not a valid secp256k1 scalar'); }
  if (!pub || pub.length !== 33) throw xrpError('XRP private key is not a valid secp256k1 scalar');
  const publicKeyHex = Buffer.from(pub).toString('hex').toUpperCase();
  const privateKeyHex = '00' + key.toString('hex').toUpperCase();
  const wallet = new Wallet(publicKeyHex, privateKeyHex);
  if (String(wallet.publicKey).toUpperCase() !== publicKeyHex) {
    throw xrpError('XRPL wallet public key mismatch: derived ' + wallet.publicKey + ' != expected ' + publicKeyHex);
  }
  if (expectedAccount && wallet.classicAddress !== expectedAccount) {
    throw xrpError('XRP wallet/address mismatch: derived ' + wallet.classicAddress + ' != deposit account ' + expectedAccount + '; refusing to sign');
  }
  return { wallet, publicKeyHex, privateKeyHex, classicAddress: wallet.classicAddress };
}

/** Sign a prepared Payment tx and verify the signature against our own pubkey before broadcast. */
export function xrpSignPayment(wallet, prepared) {
  const signed = wallet.sign(prepared);
  if (!signed || !signed.tx_blob) throw xrpError('XRP signing produced no tx_blob');
  let ok = false;
  try { ok = wallet.verifyTransaction(signed.tx_blob); } catch { ok = false; }
  if (!ok) throw Object.assign(new Error('XRP signature self-verification failed; refusing to broadcast'), { code: 'BROADCAST_FAILED' });
  return signed;
}

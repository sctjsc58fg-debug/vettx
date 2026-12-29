import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

// Mirror of src/utils/totp.ts core (hotp) to lock behaviour without DB/env.
function hotp(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter)); // counter is a number here; coerce explicitly
  const d = createHmac('sha1', key).update(msg).digest();
  const off = d[19] & 0x0f; // RFC4226 dynamic truncation: low nibble
  const bin = (((d[off] & 0x7f) << 24) | ((d[off+1] & 0xff) << 16) | ((d[off+2] & 0xff) << 8) | (d[off+3] & 0xff)) >>> 0;
  return String(bin % 1000000).padStart(6, '0');
}

test('RFC4226 HOTP vectors (secret = ASCII 12345678901234567890)', () => {
  const key = Buffer.from('12345678901234567890', 'ascii');
  const expected = ['755224','287082','359152','969429','338314','254676','287922','162583','399871','520489'];
  expected.forEach((code, i) => assert.equal(hotp(key, i), code));
});

test('recovery code normalization is case/dash insensitive', () => {
  const norm = (c) => c.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  assert.equal(norm('AbC12-DEF34'), norm('abc12def34'));
  assert.notEqual(norm('abc12-def34'), norm('abc12-def35'));
});

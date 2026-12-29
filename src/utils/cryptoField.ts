
import { createCipheriv, createDecipheriv, randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
function key32(raw: string|undefined, name: string): Buffer {
  if(!raw) throw new Error(name+' not configured');
  if(/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw,'hex');
  const h = createHash('sha256').update(raw).digest(); return h;
}
export function encryptField(plain: string): string {
  const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key32(env.PAYMENT_DETAILS_ENC_KEY,'PAYMENT_DETAILS_ENC_KEY'), iv);
  const ct = Buffer.concat([c.update(plain,'utf8'), c.final()]); const tag = c.getAuthTag();
  return ['v1', iv.toString('hex'), tag.toString('hex'), ct.toString('hex')].join('.');
}
export function decryptField(stored: string): string {
  const p = stored.split('.'); if(p.length!==4||p[0]!=='v1') throw new Error('bad ciphertext format');
  const d = createDecipheriv('aes-256-gcm', key32(env.PAYMENT_DETAILS_ENC_KEY,'PAYMENT_DETAILS_ENC_KEY'), Buffer.from(p[1] as string,'hex'));
  d.setAuthTag(Buffer.from(p[2] as string,'hex'));
  return Buffer.concat([d.update(Buffer.from(p[3] as string,'hex')), d.final()]).toString('utf8');
}
export function maskAccount(v: string): string { const d=v.replace(/[^A-Za-z0-9]/g,''); return d.length<=4? '****' : '****'+d.slice(-4); }
export function hmacHex(secret: string, data: string): string { return createHmac('sha256', secret).update(data).digest('hex'); }
export function timingSafeEqualHex(a: string, b: string): boolean {
  try { const ba=Buffer.from(a,'hex'), bb=Buffer.from(b,'hex'); if(ba.length!==bb.length||ba.length===0) return false; return timingSafeEqual(ba,bb); } catch { return false; }
}
export function verifyWebhookSignature(rawBody: string, signatureHex: string, timestampSec: number, secret: string, toleranceSec=300): boolean {
  const now = Math.floor(Date.now()/1000); if(Math.abs(now-timestampSec)>toleranceSec) return false;
  // Signed payload: "<ts>.<rawBody>" (Alchemy/QuickNode-style). Parenthesised casts/masks explicit.
  const expected = hmacHex(secret, String(timestampSec)+'.'+rawBody);
  return timingSafeEqualHex(expected, signatureHex.toLowerCase());
}

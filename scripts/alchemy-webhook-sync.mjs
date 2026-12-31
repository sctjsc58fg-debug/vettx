#!/usr/bin/env node
/**
 * Sync active deposit addresses into Alchemy Notify Address Activity webhooks.
 *
 * Free-tier friendly: one webhook per supported chain (ETH_SEPOLIA, ETH_MAINNET,
 * BNB_MAINNET, SOLANA_MAINNET, SOLANA_DEVNET, BITCOIN_MAINNET/BITCOIN_TESTNET4
 * by BTC_NETWORK), up to 100,000 addresses each.
 * New deposit addresses are added automatically; addresses no longer active are
 * pruned so the watched set stays O(active intents), not O(all users ever).
 *
 * Usage:
 *   ALCHEMY_NOTIFY_AUTH_TOKEN=... ALCHEMY_WEBHOOK_URL=https://your-host/api/escrow/webhooks/alchemy \
 *     node scripts/alchemy-webhook-sync.mjs [--dry-run]
 *
 * Secrets are read from .env / environment and written back to .env as
 * ALCHEMY_WEBHOOK_IDS_JSON and ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON (never printed).
 */
import 'dotenv/config';
import fs from 'node:fs';
import { PrismaClient } from '@prisma/client';

const API = 'https://dashboard.alchemy.com/api';
// BTC uses BITCOIN_MAINNET or BITCOIN_TESTNET4 depending on BTC_NETWORK
// (testnet/signet -> Testnet4, matching src/config/alchemy.ts). Alchemy's
// Bitcoin Address Activity webhook is in beta (mainnet + Testnet4, confirmed
// blocks only); if the create call rejects the network on your plan, the
// Esplora poller in watcher.service.ts remains the BTC backstop.
const btcNet = (process.env.BTC_NETWORK === 'testnet' || process.env.BTC_NETWORK === 'signet')
  ? 'BITCOIN_TESTNET4' : 'BITCOIN_MAINNET';
const NETWORKS = {
  SEPOLIA: 'ETH_SEPOLIA',
  ETHEREUM: 'ETH_MAINNET',
  BSC: 'BNB_MAINNET',
  SOLANA: 'SOLANA_MAINNET',
  SOLANA_DEVNET: 'SOLANA_DEVNET',
  BITCOIN: btcNet,
};
const dryRun = process.argv.includes('--dry-run');
const token = process.env.ALCHEMY_NOTIFY_AUTH_TOKEN;
const webhookUrl = process.env.ALCHEMY_WEBHOOK_URL;

if (!token || !webhookUrl) {
  console.error('ALCHEMY_NOTIFY_AUTH_TOKEN and ALCHEMY_WEBHOOK_URL are required');
  process.exit(1);
}
try { const u = new URL(webhookUrl); if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new Error(); }
catch { console.error('ALCHEMY_WEBHOOK_URL must be an https:// URL (or localhost for dev)'); process.exit(1); }

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: { 'X-Alchemy-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* keep empty */ }
    if (res.status === 429 || res.status === 503) { await delay(600 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(method + ' ' + path + ' failed (' + res.status + '): ' + String(json?.message ?? text).slice(0, 200));
    return json;
  }
  throw new Error(method + ' ' + path + ' failed after retries');
}
async function listWebhookAddresses(webhookId) {
  const out = [];
  let after;
  for (;;) {
    const q = '?webhook_id=' + encodeURIComponent(webhookId) + '&limit=100' + (after ? '&after=' + encodeURIComponent(after) : '');
    const j = await api('GET', '/webhook-addresses' + q);
    out.push(...(Array.isArray(j?.data) ? j.data : []));
    after = j?.pagination?.cursors?.after;
    if (!after) break;
  }
  return out;
}
function parseEnvMap(name) {
  try { const v = JSON.parse(process.env[name] || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {}; }
  catch { return {}; }
}
function upsertEnvMap(name, obj) {
  if (dryRun) return;
  const file = '.env';
  const line = name + '=' + JSON.stringify(obj);
  let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const re = new RegExp('^' + name + '=.*$', 'm');
  content = re.test(content) ? content.replace(re, line) : (content.trimEnd() + '\n' + line + '\n');
  fs.writeFileSync(file, content, { mode: 0o600 });
}

const ids = parseEnvMap('ALCHEMY_WEBHOOK_IDS_JSON');
const signingKeys = parseEnvMap('ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON');
const prisma = new PrismaClient();
try {
  const rows = await prisma.depositAddress.findMany({
    where: { isActive: true, network: { in: Object.keys(NETWORKS) } },
    select: { address: true, network: true },
    distinct: ['network', 'address'],
  });
  const byNetwork = new Map();
  for (const r of rows) {
    const alchemyNet = NETWORKS[r.network];
    if (!alchemyNet) continue;
    if (!byNetwork.has(alchemyNet)) byNetwork.set(alchemyNet, new Set());
    // Alchemy expects lowercase EVM addresses; Solana/BTC addresses are case-sensitive.
    const addr = r.network === 'SOLANA' || r.network === 'SOLANA_DEVNET' || r.network === 'BITCOIN' ? r.address : r.address.toLowerCase();
    byNetwork.get(alchemyNet).add(addr);
  }
  const teamWebhooks = await api('GET', '/team-webhooks');
  const existing = Array.isArray(teamWebhooks?.data) ? teamWebhooks.data : [];
  for (const [prismaNet, alchemyNet] of Object.entries(NETWORKS)) {
    const desired = Array.from(byNetwork.get(alchemyNet) ?? []);
    if (!desired.length && !ids[alchemyNet]) continue;
    let webhookId = ids[alchemyNet];
    let webhook = existing.find((w) => w.id === webhookId);
    if (!webhook) {
      webhook = existing.find((w) => w.network === alchemyNet && w.webhook_url === webhookUrl && w.webhook_type === 'ADDRESS_ACTIVITY');
      if (webhook) webhookId = webhook.id;
    }
    if (!webhookId) {
      if (dryRun) { console.log('[dry-run] would create webhook for ' + alchemyNet + ' with ' + desired.length + ' addresses'); continue; }
      const created = await api('POST', '/create-webhook', {
        network: alchemyNet,
        webhook_type: 'ADDRESS_ACTIVITY',
        webhook_url: webhookUrl,
        name: 'p2p-marketplace-deposits-' + alchemyNet,
        addresses: desired.slice(0, 100000),
      });
      webhookId = created?.data?.id;
      if (!webhookId) throw new Error('create-webhook returned no id for ' + alchemyNet);
      ids[alchemyNet] = webhookId;
      if (created?.data?.signing_key) signingKeys[webhookId] = created.data.signing_key;
      console.log('created ' + alchemyNet + ' webhook ' + webhookId + ' (' + desired.length + ' addresses)');
      await delay(600);
      continue;
    }
    if (webhook?.signing_key) signingKeys[webhookId] = webhook.signing_key;
    const current = (await listWebhookAddresses(webhookId)).map((a) => String(a));
    const want = new Set(desired);
    const have = new Set(current);
    const toAdd = desired.filter((a) => !have.has(a));
    const toRemove = current.filter((a) => !want.has(a));
    if (!toAdd.length && !toRemove.length) { console.log(alchemyNet + ': up to date (' + current.length + ' addresses)'); continue; }
    if (dryRun) { console.log('[dry-run] ' + alchemyNet + ': +' + toAdd.length + ' / -' + toRemove.length); continue; }
    for (let i = 0; i < Math.max(toAdd.length, toRemove.length); i += 500) {
      await api('PATCH', '/update-webhook-addresses', {
        webhook_id: webhookId,
        addresses_to_add: toAdd.slice(i, i + 500),
        addresses_to_remove: toRemove.slice(i, i + 500),
      });
      await delay(600);
    }
    console.log(alchemyNet + ': +' + toAdd.length + ' / -' + toRemove.length + ' addresses');
  }
  upsertEnvMap('ALCHEMY_WEBHOOK_IDS_JSON', ids);
  upsertEnvMap('ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON', signingKeys);
  console.log('Sync complete. Signing keys stored in .env (ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON), not printed.');
} finally {
  await prisma.$disconnect();
}

/**
 * Development seed ONLY. Never run in production.
 *
 * - Refuses to run when NODE_ENV=production.
 * - Demo passwords must be supplied via env vars with SEED_DEMO=true;
 *   there are no hardcoded demo credentials anymore.
 * - Production first-admin bootstrap lives in scripts/seed-admin.mjs.
 */
import { PrismaClient, Role, ListingStatus } from '@prisma/client';
import argon2 from 'argon2';

const prisma = new PrismaClient();

async function hash(pw: string): Promise<string> {
  return argon2.hash(pw, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data in production.');
    process.exit(1);
  }
  if (process.env.SEED_DEMO !== 'true') {
    console.log('Seed skipped: set SEED_DEMO=true to create demo data (dev only).');
    return;
  }

  const passwords = {
    admin: process.env.SEED_ADMIN_PASSWORD,
    seller: process.env.SEED_SELLER_PASSWORD,
    buyer: process.env.SEED_BUYER_PASSWORD,
  };
  if (!passwords.admin || !passwords.seller || !passwords.buyer) {
    console.error('SEED_ADMIN_PASSWORD, SEED_SELLER_PASSWORD and SEED_BUYER_PASSWORD must all be set when SEED_DEMO=true.');
    process.exit(1);
  }
  const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@marketplace.local').toLowerCase();

  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {},
    create: { email: adminEmail, passwordHash: await hash(passwords.admin), displayName: 'Admin', firstName: 'System', lastName: 'Admin', role: Role.ADMIN },
  });
  const seller = await prisma.user.upsert({
    where: { email: 'seller@example.com' },
    update: {},
    create: { email: 'seller@example.com', passwordHash: await hash(passwords.seller!), displayName: 'Alice Seller', firstName: 'Alice', location: 'San Francisco, CA', role: Role.USER },
  });
  await prisma.user.upsert({
    where: { email: 'buyer@example.com' },
    update: {},
    create: { email: 'buyer@example.com', passwordHash: await hash(passwords.buyer!), displayName: 'Bob Buyer', firstName: 'Bob', location: 'New York, NY', role: Role.USER },
  });
  console.log('Admin: ' + admin.email + '  Seller: seller@example.com  Buyer: buyer@example.com');

  const btc = await prisma.category.upsert({ where: { slug: 'bitcoin' }, update: {}, create: { name: 'Bitcoin', slug: 'bitcoin', description: 'BTC P2P listings' } });
  const eth = await prisma.category.upsert({ where: { slug: 'ethereum' }, update: {}, create: { name: 'Ethereum', slug: 'ethereum', description: 'ETH P2P listings' } });
  const stable = await prisma.category.upsert({ where: { slug: 'stablecoins' }, update: {}, create: { name: 'Stablecoins', slug: 'stablecoins', description: 'USDT / USDC listings' } });
  console.log('Crypto categories created');

  const existing = await prisma.listing.count();
  if (existing === 0) {
    await prisma.listing.createMany({
      data: [
        { title: 'Sell BTC - bank transfer', description: 'Selling BTC via instant bank transfer. Trusted traders only.', price: 65000, currency: 'USD', asset: 'BTC', minAmount: '0.001', maxAmount: '0.5', status: ListingStatus.ACTIVE, location: 'San Francisco, CA', images: [], sellerId: seller.id, categoryId: btc.id },
        { title: 'Buy ETH - SEPA', description: 'Buying ETH via SEPA. Fast settlement, ID verified.', price: 3200, currency: 'EUR', asset: 'ETH', minAmount: '0.01', maxAmount: '5', status: ListingStatus.ACTIVE, location: 'Berlin, DE', images: [], sellerId: seller.id, categoryId: eth.id },
        { title: 'USDT OTC - large orders', description: 'USDT available for OTC-sized orders. Escrow available.', price: 1.0, currency: 'USD', asset: 'USDT', minAmount: '100', maxAmount: '50000', status: ListingStatus.ACTIVE, location: 'New York, NY', images: [], sellerId: seller.id, categoryId: stable.id },
      ],
    });
    console.log('Sample crypto listings created');
  }
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
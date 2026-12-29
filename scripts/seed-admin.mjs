#!/usr/bin/env node
/**
 * First-admin bootstrap (runs only when SEED_ON_START=true).
 * - Idempotent: does nothing if any ADMIN already exists.
 * - Creates exactly one admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD.
 * - No demo users, no hardcoded credentials.
 */
import { PrismaClient, Role } from '@prisma/client';
import argon2 from 'argon2';

const prisma = new PrismaClient();

async function main() {
  const email = (process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || '';
  if (!email || !password) {
    console.error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required when SEED_ON_START=true');
    process.exit(1);
  }

  const existingAdmin = await prisma.user.findFirst({
    where: { role: Role.ADMIN, deletedAt: null },
    select: { id: true },
  });
  if (existingAdmin) {
    console.log('An admin already exists; skipping seed.');
    return;
  }

  const passwordHash = await argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: Number(process.env.ARGON2_MEMORY_COST || 65536),
    timeCost: Number(process.env.ARGON2_TIME_COST || 3),
    parallelism: 1,
  });

  await prisma.user.create({
    data: {
      email,
      passwordHash,
      displayName: 'Admin',
      firstName: 'System',
      lastName: 'Admin',
      role: Role.ADMIN,
      // Operator-bootstrapped account: no inbox to verify against.
      emailVerifiedAt: new Date(),
    },
  });
  console.log('First admin created: ' + email);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
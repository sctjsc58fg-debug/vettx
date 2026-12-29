import argon2 from 'argon2';
import { env } from '../config/env.js';

/** Argon2id password hashing with OWASP-recommended parameters. */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: env.ARGON2_MEMORY_COST,
    timeCost: env.ARGON2_TIME_COST,
    parallelism: env.ARGON2_PARALLELISM,
  });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** Dummy hash used to equalise login timing when an account does not exist. */
let dummyHashPromise: Promise<string> | null = null;
export function getDummyPasswordHash(): Promise<string> {
  dummyHashPromise ??= hashPassword('dummy-password-for-timing-equalisation');
  return dummyHashPromise;
}

/** True when a stored hash uses outdated parameters and should be re-hashed on login. */
export function needsRehash(hash: string): boolean {
  try {
    const opts = {
      memoryCost: env.ARGON2_MEMORY_COST,
      timeCost: env.ARGON2_TIME_COST,
      parallelism: env.ARGON2_PARALLELISM,
    } as Parameters<typeof argon2.needsRehash>[1];
    return argon2.needsRehash(hash, opts);
  } catch {
    return false;
  }
}
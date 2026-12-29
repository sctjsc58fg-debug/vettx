import { Network } from '@prisma/client';
import { env } from '../config/env.js';
import { ValidationError } from './errors.js';

/**
 * Optional address blocklist. Addresses are compared case-insensitively to
 * ADDRESS_BLOCKLIST (comma-separated). Empty list screens nothing.
 * Called before pool note mint / pool payout broadcast. Not an AML/sanctions
 * integration — just an operator denylist for known-bad addresses.
 */
export function screenAddress(network: Network, address: string | undefined | null): void {
  if (!address) return;
  const blocked = env.ADDRESS_BLOCKLIST.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (blocked.includes(address.trim().toLowerCase())) {
    throw new ValidationError('Address is on the operator blocklist for ' + network);
  }
}

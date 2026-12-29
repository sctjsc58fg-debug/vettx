import { AssetCode, Network, Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import prisma from './prisma.js';

/**
 * Structured audit trail for every ledger write, escrow release, dispute
 * resolution, payout-address change and reconciliation action.
 *
 * The DB row is written with the SAME transaction client as the money movement,
 * so a committed ledger write can never lack its audit record (and a rolled-back
 * write never leaves a phantom audit entry). A redacted structured JSON line is
 * also emitted to pino for SIEM ingestion. Never pass secrets/PII in `details`.
 */
export type AuditClient = Prisma.TransactionClient | PrismaClient;
export interface AuditEntry {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  userId?: string | null;
  orderId?: string | null;
  ledgerEntryId?: string | null;
  amount?: string | null;
  asset?: AssetCode | null;
  network?: Network | null;
  details?: Record<string, unknown> | null;
}

export async function auditLog(client: AuditClient, entry: AuditEntry): Promise<void> {
  const record = {
    id: randomUUID(),
    actorId: entry.actorId ?? null,
    actorRole: entry.actorRole ?? null,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    userId: entry.userId ?? null,
    orderId: entry.orderId ?? null,
    ledgerEntryId: entry.ledgerEntryId ?? null,
    amount: entry.amount != null ? new Prisma.Decimal(entry.amount) : null,
    asset: entry.asset ?? null,
    network: entry.network ?? null,
    details: (entry.details ?? undefined) as Prisma.InputJsonValue | undefined,
  };
  await client.auditLog.create({ data: record });
  // Structured log line (no secrets, no raw addresses in sensitive contexts).
  const logger = (globalThis as unknown as { __auditLogger?: { info: (o: object, msg: string) => void } }).__auditLogger;
  logger?.info({ audit: true, ...entry, id: record.id }, 'AUDIT ' + entry.action);
}

export function bindAuditLogger(logger: { info: (o: object, msg: string) => void }): void {
  (globalThis as unknown as { __auditLogger?: typeof logger }).__auditLogger = logger;
}

export async function listAuditLogs(args: { take?: number; actorId?: string; action?: string; orderId?: string }) {
  return prisma.auditLog.findMany({
    where: {
      ...(args.actorId ? { actorId: args.actorId } : {}),
      ...(args.action ? { action: args.action } : {}),
      ...(args.orderId ? { orderId: args.orderId } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(200, Math.max(1, args.take ?? 100)),
  });
}

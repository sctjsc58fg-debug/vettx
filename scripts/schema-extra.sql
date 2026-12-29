-- Extra DDL that Prisma schema cannot express (applied by the entrypoint
-- after `prisma db push` on every start; idempotent).
-- Partial unique index for BackgroundJob dedupe coalescing: at most one
-- active (PENDING/PROCESSING) job per dedupeKey; finished rows are ignored
-- so the same key can be re-enqueued later. Without it, duplicate watcher
-- jobs can be created concurrently.
CREATE UNIQUE INDEX IF NOT EXISTS "BackgroundJob_dedupeKey_active_key"
  ON "BackgroundJob"("dedupeKey")
  WHERE "dedupeKey" IS NOT NULL AND "status" IN ('PENDING','PROCESSING');

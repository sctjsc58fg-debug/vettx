#!/usr/bin/env node
/**
 * Create/refresh the least-privilege Postgres roles and table privileges used
 * by api/worker and the signer. Run ONLY with the Postgres admin credentials
 * (the one-shot db-migrate compose service); api/worker/signer containers
 * never receive the admin URL.
 *
 *   APP_DB_USER / APP_DB_PASSWORD       role for api + worker.
 *     - full DML on business tables
 *     - SELECT on SignerBroadcast (origin guard / discovery read it)
 *     - NO privileges on SignerAuthorization or SignerDailySpend
 *   SIGNER_DB_USER / SIGNER_DB_PASSWORD role for the signer process.
 *     - SELECT on business tables (verifies business records itself, read-only)
 *     - full DML on the signer's own tables (SignerAuthorization,
 *       SignerDailySpend, SignerBroadcast)
 *
 * Neither role is superuser or owns the schema, so the API side cannot read
 * or write approvals / spend limits / broadcast records, and the signer
 * cannot alter business records. Idempotent: safe to run on every deploy.
 */
import { PrismaClient } from '@prisma/client';

const SIGNER_TABLES = ['SignerAuthorization', 'SignerDailySpend', 'SignerBroadcast'];
// Tables the API may read from (never write) among the signer's own tables.
const API_READABLE_SIGNER_TABLES = ['SignerBroadcast'];

const prisma = new PrismaClient({ log: ['error'] });

function die(msg) {
  console.error('db-bootstrap: ' + msg);
  process.exit(1);
}

function ident(name, label) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name) || /^pg_/i.test(name)) {
    die(label + ' is not a valid role identifier: ' + JSON.stringify(name));
  }
  return '"' + name + '"';
}

function lit(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

const appUser = process.env.APP_DB_USER || 'app_rw';
const appPass = process.env.APP_DB_PASSWORD || '';
const signerUser = process.env.SIGNER_DB_USER || 'signer_app';
const signerPass = process.env.SIGNER_DB_PASSWORD || '';
if (!appPass) die('APP_DB_PASSWORD is required');
if (!signerPass) die('SIGNER_DB_PASSWORD is required');

const app = ident(appUser, 'APP_DB_USER');
const signer = ident(signerUser, 'SIGNER_DB_USER');
if (appUser.toLowerCase() === signerUser.toLowerCase()) die('APP_DB_USER and SIGNER_DB_USER must differ');

async function q(sql) {
  return prisma.$executeRawUnsafe(sql);
}

async function main() {
  const meta = await prisma.$queryRawUnsafe('SELECT current_user::text AS u, current_database()::text AS d');
  const adminUser = String(meta?.[0]?.u || '');
  const dbName = String(meta?.[0]?.d || '');
  if (!dbName) die('could not determine current database');
  if (adminUser.toLowerCase() === appUser.toLowerCase() || adminUser.toLowerCase() === signerUser.toLowerCase()) {
    die('APP_DB_USER / SIGNER_DB_USER must not be the admin role (' + adminUser + ')');
  }
  const db = '"' + dbName.replace(/"/g, '""') + '"';

  // 1. Roles: LOGIN, never SUPERUSER / CREATEDB / CREATEROLE / BYPASSRLS.
  for (const [role, pass, label] of [[appUser, appPass, 'APP_DB_USER'], [signerUser, signerPass, 'SIGNER_DB_USER']]) {
    const quoted = ident(role, label);
    await q(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${lit(role)}) THEN
        CREATE ROLE ${quoted} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      END IF;
    END $do$`);
    // Re-assert attributes + rotate password to the configured value.
    await q(`ALTER ROLE ${quoted} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD ${lit(pass)}`);
    await q(`GRANT CONNECT ON DATABASE ${db} TO ${quoted}`);
  }

  // 2. Public schema: usage only; nobody but the owner may create objects.
  await q('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await q(`GRANT USAGE ON SCHEMA public TO ${app}, ${signer}`);

  // 3. Existing tables. API role: DML on business tables, read-only on
  //    SignerBroadcast, nothing on approvals / spend limits.
  await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${app}`);
  await q(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${app}`);
  const hasMigrations = await prisma.$queryRawUnsafe(`SELECT to_regclass('public."_prisma_migrations"')::text AS t`);
  if (hasMigrations?.[0]?.t) await q(`REVOKE ALL ON TABLE "_prisma_migrations" FROM ${app}`);

  let signerTablesPresent = 0;
  for (const table of SIGNER_TABLES) {
    const found = await prisma.$queryRawUnsafe('SELECT to_regclass($1)::text AS t', 'public."' + table + '"');
    if (!found?.[0]?.t) continue;
    signerTablesPresent++;
    // Signer owns writes on its own tables; the API role keeps none (except
    // the explicit read-only guard lookup on SignerBroadcast).
    await q(`REVOKE ALL ON TABLE "${table}" FROM ${app}, PUBLIC`);
    await q(`REVOKE ALL ON TABLE "${table}" FROM ${signer}`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "${table}" TO ${signer}`);
    if (API_READABLE_SIGNER_TABLES.includes(table)) {
      await q(`GRANT SELECT ON TABLE "${table}" TO ${app}`);
    }
  }
  if (signerTablesPresent === 0) {
    console.warn('db-bootstrap: signer tables not found yet; run migrations first');
  }

  // 4. Signer role: read-only on business tables.
  await q(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${signer}`);
  await q(`GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${signer}`);

  // 5. Future tables created by this admin role: API gets business DML by
  //    default, signer gets SELECT. The signer tables are re-revoked above on
  //    every run (this script runs right after migrations).
  await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app}`);
  await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${app}`);
  await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${signer}`);
  await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO ${signer}`);

  // 6. Assert the isolation actually holds (fail closed if a grant lingers).
  const privs = await prisma.$queryRawUnsafe(
    `SELECT table_name, privilege_type FROM information_schema.role_table_grants
      WHERE grantee = $1 AND table_schema = 'public' AND table_name IN ('SignerAuthorization','SignerDailySpend','SignerBroadcast')`,
    appUser,
  );
  for (const row of privs || []) {
    if (row.table_name !== 'SignerBroadcast' || row.privilege_type !== 'SELECT') {
      die('refused: ' + appUser + ' still has ' + row.privilege_type + ' on ' + row.table_name);
    }
  }
  // Also make sure the API role is not a member of the signer role or vice versa.
  const memberships = await prisma.$queryRawUnsafe(
    `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mem ON mem.oid = m.member
      WHERE (r.rolname = $1 AND mem.rolname = $2) OR (r.rolname = $2 AND mem.rolname = $1)`,
    appUser, signerUser,
  );
  if ((memberships || []).length > 0) die('refused: app and signer roles must not be members of each other');

  console.log('db-bootstrap: roles ' + appUser + ' and ' + signerUser + ' configured; signer tables isolated from ' + appUser);
}

main().catch((e) => { console.error('db-bootstrap failed:', e?.message || e); process.exit(1); }).finally(() => prisma.$disconnect());

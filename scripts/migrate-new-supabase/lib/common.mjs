// Shared helpers for the one-off move to the new Supabase project.
// Never print NEW_DB_URL or any key: only key *names* may appear in output.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
export const { Client } = require('pg');

export const DEFAULT_EXPORT_DIR =
  'E:/Personal/nextJs/wacrm-biodata-backup/export-2026-12-02T05-54-10-968Z';

export const REQUIRED_NEW_KEYS = [
  'NEW_SUPABASE_URL',
  'NEW_SUPABASE_PUBLISHABLE_KEY',
  'NEW_SUPABASE_SECRET_KEY',
  'NEW_DB_URL',
];

/** Parse KEY=VALUE lines from .env.new. Returns the map; values stay in memory only. */
export function loadEnvNew() {
  const file = path.join(REPO_ROOT, '.env.new');
  if (!fs.existsSync(file)) {
    throw new Error('.env.new not found in repo root. Create it first (see the brief, section 3).');
  }
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const missing = REQUIRED_NEW_KEYS.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`.env.new is missing: ${missing.join(', ')}`);
  }
  return env;
}

/** Print which keys are present, never their values. */
export function describeEnvKeys(env) {
  for (const k of REQUIRED_NEW_KEYS) {
    console.log(`  ${k}: ${env[k] ? 'set' : 'MISSING'}`);
  }
}

export async function connect(dbUrl) {
  const client = new Client({
    // Same TLS handling as export-db.mjs (Supabase pooler certs).
    connectionString: dbUrl.replace(/[?&]sslmode=[^&]*/, ''),
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  await client.query('SET statement_timeout = 0');
  return client;
}

/** Read the export's expected row counts: { 'schema.table': rows }. */
export function readExpectedCounts(exportDir) {
  const summary = JSON.parse(fs.readFileSync(path.join(exportDir, '_summary.json'), 'utf8'));
  return Object.fromEntries(summary.tables.map((t) => [t.table, t.rows]));
}

/** Print the SQL text around a Postgres error position so the failing statement is visible. */
export function explainSqlError(sql, err) {
  const pos = Number(err.position);
  if (!pos) return '';
  const start = Math.max(0, pos - 300);
  const end = Math.min(sql.length, pos + 200);
  return `--- SQL near character ${pos} ---\n${sql.slice(start, end)}\n---`;
}

// Manual full data backup of the Supabase Postgres database, over a direct connection.
//
// Replaces the old REST-based backup-supabase.sh, which stopped at PostgREST's
// 1,000-row page limit and could not see auth.users.
//
// What it writes (one folder per run, outside the git repo):
//   public.*.jsonl        every public table, one JSON row per line
//   auth.users.jsonl, auth.identities.jsonl
//   storage.buckets.jsonl, storage.objects.jsonl   (metadata only; file bytes are not downloaded)
//   _summary.json         row count per table
//
// Usage:
//   SUPABASE_DB_URL=postgresql://... npm run backup:supabase -- [outputDir]
//   (falls back to NEW_DB_URL in .env.new)
// The output contains real customer data. Keep it out of git and move it somewhere encrypted.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const { Client } = require('pg');

const PAGE = 1000;

function dbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL;
  const envFile = path.join(repoRoot, '.env.new');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^\s*NEW_DB_URL\s*=\s*(.*?)\s*$/m);
    if (m) return m[1];
  }
  throw new Error('Set SUPABASE_DB_URL (or add NEW_DB_URL to .env.new).');
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve(process.argv[2] || path.join(repoRoot, '..', 'wacrm-biodata-backups', stamp));
fs.mkdirSync(outDir, { recursive: true });

const client = new Client({
  connectionString: dbUrl().replace(/[?&]sslmode=[^&]*/, ''),
  ssl: { rejectUnauthorized: false },
});
await client.connect();
await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); // consistent snapshot

const qi = (s) => `"${s.replaceAll('"', '""')}"`;

/** Single-column primary key of a table, or null. */
async function primaryKey(schema, table) {
  const { rows } = await client.query(
    `SELECT a.attname AS col, array_length(c.conkey, 1) AS n
     FROM pg_constraint c
     JOIN pg_class cc ON cc.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = cc.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'p' AND n.nspname = $1 AND cc.relname = $2`,
    [schema, table],
  );
  return rows.length === 1 && rows[0].n === 1 ? rows[0].col : null;
}

/** Dump one table to <name>.jsonl. Keyset paging on the primary key, OFFSET otherwise. */
async function dumpTable(schema, table) {
  const fq = `${qi(schema)}.${qi(table)}`;
  const pk = await primaryKey(schema, table);
  const file = path.join(outDir, `${schema}.${table}.jsonl`);
  const out = fs.createWriteStream(file, { encoding: 'utf8' });
  let count = 0;
  let last = null;
  let offset = 0;
  for (;;) {
    let res;
    if (pk) {
      res = await client.query(
        `SELECT to_jsonb(t) AS r, t.${qi(pk)}::text AS k FROM ${fq} t
         ${last === null ? '' : `WHERE t.${qi(pk)} > $1`}
         ORDER BY t.${qi(pk)} LIMIT ${PAGE}`,
        last === null ? [] : [last],
      );
    } else {
      res = await client.query(
        `SELECT to_jsonb(t) AS r, NULL::text AS k FROM ${fq} t LIMIT ${PAGE} OFFSET ${offset}`,
      );
      offset += PAGE;
    }
    if (res.rows.length === 0) break;
    for (const row of res.rows) out.write(JSON.stringify(row.r) + '\n');
    count += res.rows.length;
    if (pk) last = res.rows[res.rows.length - 1].k;
    if (res.rows.length < PAGE) break;
  }
  await new Promise((resolve) => out.end(resolve));
  if (!pk) console.warn(`  ${schema}.${table}: no single-column primary key, dumped with OFFSET paging`);
  return count;
}

const tables = [];
const { rows: pubRows } = await client.query(
  `SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
);
for (const r of pubRows) tables.push([r.schemaname, r.tablename]);
tables.push(['auth', 'users'], ['auth', 'identities'], ['storage', 'buckets'], ['storage', 'objects']);

const summary = {};
for (const [schema, table] of tables) {
  summary[`${schema}.${table}`] = await dumpTable(schema, table);
  console.log(`${schema}.${table}: ${summary[`${schema}.${table}`]}`);
}

await client.query('COMMIT');
await client.end();

fs.writeFileSync(
  path.join(outDir, '_summary.json'),
  JSON.stringify({ exported_at: new Date().toISOString(), tables: summary }, null, 2),
);
console.log(`\nBackup complete: ${outDir}`);

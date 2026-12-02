// Step B check — compare the NEW database's public schema and buckets with the export.
// Read-only. Prints every difference; expected differences are pgvector's own functions
// and Supabase built-ins (rls_auto_enable), which are not compared here.
// Usage: node scripts/migrate-new-supabase/verify-schema.mjs [exportDir]
import fs from 'node:fs';
import path from 'node:path';
import { loadEnvNew, connect, DEFAULT_EXPORT_DIR } from './lib/common.mjs';

const exportDir = process.argv[2] || DEFAULT_EXPORT_DIR;
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(exportDir, f), 'utf8'));
const readJsonl = (f) =>
  fs
    .readFileSync(path.join(exportDir, f), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));

function diffSets(label, exported, live) {
  const exp = new Set(exported);
  const liv = new Set(live);
  const missing = [...exp].filter((k) => !liv.has(k));
  const extra = [...liv].filter((k) => !exp.has(k));
  console.log(`${label}: export ${exp.size}, new ${liv.size}, missing ${missing.length}, extra ${extra.length}`);
  for (const k of missing) console.log(`   MISSING in new: ${k}`);
  for (const k of extra) console.log(`   EXTRA in new:   ${k}`);
  return missing.length + extra.length;
}

const env = loadEnvNew();
const client = await connect(env.NEW_DB_URL);
let problems = 0;
try {
  // --- columns (public) ---
  const expCols = readJson('_schema_columns.json')
    .filter((c) => c.table_schema === 'public')
    .map((c) => `${c.table_name}.${c.column_name} ${c.data_type} null=${c.is_nullable} def=${c.column_default ?? ''}`);
  const liveCols = (
    await client.query(`
      SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = 'public'`)
  ).rows.map((c) => `${c.table_name}.${c.column_name} ${c.data_type} null=${c.is_nullable} def=${c.column_default ?? ''}`);
  problems += diffSets('columns', expCols, liveCols);

  // --- policies (public) ---
  const polKey = (p) =>
    `${p.tablename}.${p.policyname} ${p.cmd} roles=${p.roles} qual=${p.qual ?? ''} check=${p.with_check ?? ''}`;
  const expPol = readJson('_policies.json').map(polKey);
  const livePol = (
    await client.query(`SELECT tablename, policyname, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public'`)
  ).rows.map(polKey);
  problems += diffSets('policies', expPol, livePol);

  // --- triggers (public) ---
  const expTrg = readJson('_triggers.json').map((t) => `${t.table}.${t.tgname}: ${t.def}`);
  const liveTrg = (
    await client.query(`
      SELECT c.relname AS table, t.tgname, pg_get_triggerdef(t.oid) AS def
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal`)
  ).rows.map((t) => `${t.table}.${t.tgname}: ${t.def}`);
  problems += diffSets('triggers', expTrg, liveTrg);

  // --- indexes (public) ---
  const expIdx = readJson('_indexes.json').map((i) => `${i.tablename}.${i.indexname}: ${i.indexdef}`);
  const liveIdx = (
    await client.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`)
  ).rows.map((i) => `${i.tablename}.${i.indexname}: ${i.indexdef}`);
  problems += diffSets('indexes', expIdx, liveIdx);

  // --- buckets ---
  const expBuckets = readJsonl('storage.buckets.jsonl');
  const liveBuckets = (
    await client.query(`SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets ORDER BY id`)
  ).rows;
  console.log('buckets:');
  for (const b of expBuckets) {
    const live = liveBuckets.find((x) => x.id === b.id);
    if (!live) {
      problems++;
      console.log(`   MISSING bucket ${b.id}`);
      continue;
    }
    const same =
      live.public === b.public &&
      String(live.file_size_limit ?? '') === String(b.file_size_limit ?? '') &&
      JSON.stringify(live.allowed_mime_types ?? null) === JSON.stringify(b.allowed_mime_types ?? null);
    console.log(`   ${b.id}: public=${live.public} (export ${b.public}) ${same ? 'match' : 'DIFFERS'}`);
    if (!same) problems++;
  }
} finally {
  await client.end();
}

console.log(problems === 0 ? '\nSchema matches the export.' : `\n${problems} difference(s) — review above.`);
process.exitCode = problems === 0 ? 0 : 1;

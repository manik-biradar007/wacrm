// Step A — read-only pre-flight against the NEW Supabase database.
// Usage: node scripts/migrate-new-supabase/preflight.mjs
import { loadEnvNew, describeEnvKeys, connect } from './lib/common.mjs';

const env = loadEnvNew();
describeEnvKeys(env);

const client = await connect(env.NEW_DB_URL);
try {
  const who = await client.query(
    `SELECT current_user, version(), rolsuper FROM pg_roles WHERE rolname = current_user`,
  );
  console.log('role:', who.rows[0].current_user, '| superuser:', who.rows[0].rolsuper);
  console.log('server:', who.rows[0].version.split(',')[0]);

  const userTables = await client.query(`
    SELECT n.nspname AS schema, c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname = 'public'
    ORDER BY 2`);
  console.log(`public tables: ${userTables.rowCount}`);
  for (const r of userTables.rows) console.log('  -', r.table);

  const ext = await client.query(
    `SELECT name, default_version FROM pg_available_extensions WHERE name = 'vector'`,
  );
  console.log('vector available:', ext.rowCount === 1 ? `yes (${ext.rows[0].default_version})` : 'NO');

  // session_replication_role decides how Step C turns triggers off.
  await client.query('BEGIN');
  let replicaOk = true;
  try {
    await client.query('SET LOCAL session_replication_role = replica');
  } catch (err) {
    replicaOk = false;
    console.log('session_replication_role = replica: DENIED —', err.message);
  } finally {
    await client.query('ROLLBACK');
  }
  if (replicaOk) console.log('session_replication_role = replica: allowed');

  const storageBuckets = await client
    .query(`SELECT to_regclass('storage.buckets') IS NOT NULL AS ok`)
    .catch(() => ({ rows: [{ ok: false }] }));
  console.log('storage.buckets exists:', storageBuckets.rows[0].ok);

  const verdict = userTables.rowCount === 0 ? 'EMPTY (ok to apply migrations)' : 'NOT EMPTY — stop';
  console.log('\nResult:', verdict);
  process.exitCode = userTables.rowCount === 0 ? 0 : 1;
} finally {
  await client.end();
}

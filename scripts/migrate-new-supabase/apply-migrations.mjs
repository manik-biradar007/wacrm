// Step B — apply supabase/migrations/*.sql to the NEW database, in filename order.
// One transaction per file; stops at the first error and prints the file and the SQL near it.
// Usage:
//   node scripts/migrate-new-supabase/apply-migrations.mjs            # all files
//   node scripts/migrate-new-supabase/apply-migrations.mjs --from 024 # resume from 024_*.sql
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadEnvNew, connect, explainSqlError } from './lib/common.mjs';

const fromArg = process.argv.indexOf('--from');
const from = fromArg > -1 ? process.argv[fromArg + 1] : null;

const dir = path.join(REPO_ROOT, 'supabase', 'migrations');
const files = fs
  .readdirSync(dir)
  .filter((f) => /^\d{3}_.*\.sql$/.test(f))
  .sort()
  .filter((f) => !from || f >= from);

const env = loadEnvNew();
const client = await connect(env.NEW_DB_URL);

try {
  console.log(`Applying ${files.length} migration file(s) from ${files[0]} to ${files.at(-1)}`);
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
      console.log(`ok   ${file}`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`FAIL ${file}: ${err.message}`);
      console.error(explainSqlError(sql, err));
      console.error(
        `Stopped. Nothing from ${file} was kept. Fix the cause (no migration edits), then rerun with --from ${file.slice(0, 3)}.`,
      );
      process.exitCode = 1;
      break;
    }
  }
  if (process.exitCode !== 1) console.log('All migrations applied.');
} finally {
  await client.end();
}

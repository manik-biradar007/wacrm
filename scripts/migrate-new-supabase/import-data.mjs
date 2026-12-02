// Step C — load the export's JSONL rows into the NEW database.
//
// Everything runs in ONE transaction. Any failure (including a count mismatch)
// rolls the whole load back, including the trigger changes made inside it.
//
// Triggers / FK checks:
//   1. Try SET LOCAL session_replication_role = replica (disables all triggers and FK checks).
//   2. If the role may not do that, run ALTER TABLE ... DISABLE TRIGGER USER on every target
//      table, re-enable them before COMMIT, and load in FK order. Self-referencing FK columns
//      (automation_steps.parent_step_id, messages.reply_to_message_id) are loaded as NULL and
//      filled in by a second pass, because FK checks stay on in this mode.
//
// Usage:
//   node scripts/migrate-new-supabase/import-data.mjs [exportDir] [--force-truncate]
//   --force-truncate  TRUNCATES the target tables first. Do NOT use without the user's OK.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  loadEnvNew,
  connect,
  readExpectedCounts,
  DEFAULT_EXPORT_DIR,
} from './lib/common.mjs';

const args = process.argv.slice(2);
const exportDir = args.find((a) => !a.startsWith('--')) || DEFAULT_EXPORT_DIR;
const forceTruncate = args.includes('--force-truncate');
const BATCH = 1000;

const qi = (s) => `"${s.replaceAll('"', '""')}"`;
const qt = (fq) => {
  const [schema, table] = fq.split('.');
  return `${qi(schema)}.${qi(table)}`;
};

const expected = readExpectedCounts(exportDir);
const exportFile = (fq) => path.join(exportDir, `${fq}.jsonl`);

// Targets: auth.users and auth.identities, plus every non-empty public table.
// Skipped on purpose: all other auth.* tables (sessions, refresh tokens, MFA, ...) and all storage.*.
const targets = [
  'auth.users',
  'auth.identities',
  ...Object.entries(expected)
    .filter(([t, n]) => t.startsWith('public.') && n > 0)
    .map(([t]) => t)
    .sort(),
];

async function* readBatches(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let batch = [];
  for await (const line of rl) {
    if (!line) continue;
    batch.push(JSON.parse(line));
    if (batch.length === BATCH) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

/** Parent-before-child order from FK edges [child, parent]. auth.* goes first among ready tables. */
function topoOrder(tables, edges) {
  const set = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const [child, parent] of edges) {
    if (set.has(child) && set.has(parent) && child !== parent) deps.get(child).add(parent);
  }
  const rank = (t) => (t.startsWith('auth.') ? 0 : 1);
  const done = new Set();
  const order = [];
  while (order.length < tables.length) {
    const ready = tables
      .filter((t) => !done.has(t) && [...deps.get(t)].every((p) => done.has(p)))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (ready.length === 0) {
      const rest = tables.filter((t) => !done.has(t)).sort();
      console.warn(`FK cycle among: ${rest.join(', ')} — relying on replica mode for these`);
      order.push(...rest);
      break;
    }
    order.push(ready[0]);
    done.add(ready[0]);
  }
  return order;
}

const env = loadEnvNew();
const client = await connect(env.NEW_DB_URL);

try {
  // ---- metadata from the target database (outside the transaction, read-only) ----
  const edges = (
    await client.query(`
      SELECT cn.nspname||'.'||cc.relname AS child, pn.nspname||'.'||pc.relname AS parent
      FROM pg_constraint c
      JOIN pg_class cc ON cc.oid = c.conrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      JOIN pg_class pc ON pc.oid = c.confrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace
      WHERE c.contype = 'f'`)
  ).rows.map((r) => [r.child, r.parent]);

  const order = topoOrder(targets, edges);

  const colRows = (
    await client.query(`
      SELECT table_schema||'.'||table_name AS t, column_name, is_generated, is_identity
      FROM information_schema.columns WHERE table_schema IN ('auth','public')`)
  ).rows;
  const insertable = new Map();
  const hasIdentity = new Set();
  for (const r of colRows) {
    if (!insertable.has(r.t)) insertable.set(r.t, new Set());
    if (r.is_generated !== 'ALWAYS') insertable.get(r.t).add(r.column_name);
    if (r.is_identity === 'YES') hasIdentity.add(r.t);
  }

  // Self-referencing single-column FKs, and primary keys (needed for the second pass).
  const selfRef = new Map();
  for (const r of (
    await client.query(`
      SELECT cn.nspname||'.'||cc.relname AS t, a.attname AS col
      FROM pg_constraint c
      JOIN pg_class cc ON cc.oid = c.conrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.conrelid = c.confrelid AND array_length(c.conkey,1) = 1`)
  ).rows) {
    if (!selfRef.has(r.t)) selfRef.set(r.t, []);
    selfRef.get(r.t).push(r.col);
  }
  const pkOf = new Map();
  for (const r of (
    await client.query(`
      SELECT cn.nspname||'.'||cc.relname AS t, a.attname AS col, array_length(c.conkey,1) AS n
      FROM pg_constraint c
      JOIN pg_class cc ON cc.oid = c.conrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'p'`)
  ).rows) {
    pkOf.set(r.t, { col: r.col, n: r.n });
  }

  // Sequences to reset afterwards.
  const seqCols = (
    await client.query(`
      SELECT table_schema||'.'||table_name AS t, column_name
      FROM information_schema.columns
      WHERE table_schema IN ('auth','public')
        AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')`)
  ).rows;

  console.log('Load order:');
  order.forEach((t, i) => console.log(`  ${i + 1}. ${t} (${expected[t]} rows)`));
  console.log(`Self-referencing FK columns: ${JSON.stringify(Object.fromEntries(selfRef))}`);

  // ---- the load, one transaction ----
  await client.query('BEGIN');
  try {
    // Refuse to load over existing data unless explicitly forced.
    for (const t of targets) {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${qt(t)}`);
      if (rows[0].n > 0) {
        if (!forceTruncate) {
          throw new Error(`${t} already has ${rows[0].n} rows. Refusing to load (use --force-truncate only with the user's OK).`);
        }
        console.log(`--force-truncate: truncating ${t} (${rows[0].n} rows)`);
        await client.query(`TRUNCATE ${qt(t)}`);
      }
    }

    // Turn off triggers and FK checks.
    let replicaMode = false;
    await client.query('SAVEPOINT triggers_off');
    try {
      await client.query('SET LOCAL session_replication_role = replica');
      replicaMode = true;
      await client.query('RELEASE SAVEPOINT triggers_off');
      console.log('Triggers and FK checks: session_replication_role = replica');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT triggers_off');
      console.log(`session_replication_role not permitted (${err.message}); using DISABLE TRIGGER USER`);
      for (const t of order) await client.query(`ALTER TABLE ${qt(t)} DISABLE TRIGGER USER`);
    }

    const loaded = {};
    for (const t of order) {
      const file = exportFile(t);
      if (!fs.existsSync(file)) throw new Error(`Missing export file ${file}`);
      const cols = [...insertable.get(t)];
      const overriding = hasIdentity.has(t) ? 'OVERRIDING SYSTEM VALUE ' : '';
      const needsSecondPass = !replicaMode && selfRef.has(t);
      const selfCols = needsSecondPass ? selfRef.get(t) : [];
      let insertCols = null;
      let count = 0;

      for await (const batch of readBatches(file)) {
        if (insertCols === null) {
          insertCols = cols.filter((c) => c in batch[0]);
        }
        const rows = batch.map((r) => {
          for (const c of insertCols) {
            if (!(c in r)) throw new Error(`${t}: row is missing column ${c}`);
          }
          if (needsSecondPass) {
            const copy = { ...r };
            for (const c of selfCols) copy[c] = null;
            return copy;
          }
          return r;
        });
        const list = insertCols.map(qi).join(', ');
        await client.query(
          `INSERT INTO ${qt(t)} (${list}) ${overriding}SELECT ${list} FROM jsonb_populate_recordset(NULL::${qt(t)}, $1::jsonb)`,
          [JSON.stringify(rows)],
        );
        count += batch.length;
        if ((count / BATCH) % 20 === 0) console.log(`  ${t}: ${count} rows`);
      }

      if (needsSecondPass && insertCols !== null) {
        const pk = pkOf.get(t);
        if (!pk || pk.n !== 1) throw new Error(`${t}: second pass needs a single-column primary key`);
        for await (const batch of readBatches(file)) {
          const rows = batch.map((r) => {
            const out = { [pk.col]: r[pk.col] };
            for (const c of selfCols) out[c] = r[c] ?? null;
            return out;
          });
          const sets = selfCols.map((c) => `${qi(c)} = r.${qi(c)}`).join(', ');
          await client.query(
            `UPDATE ${qt(t)} AS x SET ${sets} FROM jsonb_populate_recordset(NULL::${qt(t)}, $1::jsonb) AS r WHERE x.${qi(pk.col)} = r.${qi(pk.col)}`,
            [JSON.stringify(rows)],
          );
        }
      }

      loaded[t] = count;
      console.log(`loaded ${t}: ${count}`);
    }

    // Reset sequences / identity columns to max(id).
    for (const { t, column_name } of seqCols) {
      if (!loaded[t] && !expected[t]) continue;
      const { rows } = await client.query(`SELECT pg_get_serial_sequence($1, $2) AS seq`, [qt(t), column_name]);
      const seq = rows[0].seq;
      if (!seq) continue;
      await client.query(
        `SELECT setval($1::regclass, COALESCE(m, 1), m IS NOT NULL) FROM (SELECT max(${qi(column_name)}) AS m FROM ${qt(t)}) x`,
        [seq],
      );
    }

    if (!replicaMode) {
      for (const t of order) await client.query(`ALTER TABLE ${qt(t)} ENABLE TRIGGER USER`);
    }

    // ---- verify inside the transaction; any mismatch rolls back ----
    const publicTables = Object.keys(expected).filter((t) => t.startsWith('public.') || t === 'auth.users' || t === 'auth.identities');
    let mismatches = 0;
    console.log('\nRow counts (new vs export):');
    for (const t of publicTables) {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${qt(t)}`);
      const ok = rows[0].n === expected[t];
      if (!ok) mismatches++;
      console.log(`  ${ok ? 'ok  ' : 'DIFF'} ${t}: ${rows[0].n} (export ${expected[t]})`);
    }
    const one = await client.query(`
      SELECT (SELECT count(*) FROM public.profiles)::int AS profiles, (SELECT count(*) FROM public.accounts)::int AS accounts`);
    if (one.rows[0].profiles !== 1 || one.rows[0].accounts !== 1) {
      throw new Error(`Expected exactly 1 profile and 1 account, found ${JSON.stringify(one.rows[0])}`);
    }
    if (mismatches > 0) throw new Error(`${mismatches} table(s) do not match the export. Rolling back.`);

    await client.query('COMMIT');
    console.log('\nCOMMITTED. Every table matches _summary.json.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`\nROLLED BACK: ${err.message}`);
    process.exitCode = 1;
  }
} finally {
  await client.end();
}

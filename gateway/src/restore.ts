/**
 * Restores a complete Supabase pg_dump (Lovable's export or a FAILSAFE full copy) into a Supabase
 * project the owner controls. Written to work for any app, not one in particular:
 *
 *  1. Extensions the app used are switched on first (vector, pg_trgm, pg_cron, pg_net, ...).
 *  2. Logins: auth users, identities, MFA factors and passkey tables (data only; the new project
 *     already has the auth tables).
 *  3. Every schema the app created (public and any others, e.g. a "brain" or "memory" schema):
 *     tables, rows, functions, views, policies, triggers and sequences, with grants when every
 *     role they name exists in the new project.
 *  4. The pieces that live in Supabase's own schemas but belong to the app: triggers on auth tables
 *     (the sign-up trigger that creates profiles), storage policies and triggers, realtime
 *     publication membership, and bucket records when the new project has none.
 *  5. Scheduled jobs (pg_cron), in their own step, so a version difference cannot undo the rest.
 *  6. Vault secrets, recreated from the unlocked copy FAILSAFE capture took (a Vault entry cannot be
 *     decrypted in another project).
 *  7. Row counts: every table's rows counted while streaming, then counted again in the new project.
 *
 * Everything streams through one rewrite: the old project's address and keys become the new
 * project's, so jobs, webhooks, Vault entries and stored file links point at the new project.
 * Each step runs in one transaction that rolls back on the first error.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { lastLines, run } from './util.js';

export const MANAGED_SCHEMAS = new Set([
  'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public', 'pgbouncer',
  'pgsodium', 'pgsodium_masks', 'vault', 'supabase_functions', 'supabase_migrations', 'net', 'cron',
  '_analytics', 'information_schema', 'pgmq', 'pgmq_public', 'topology', 'tiger', 'tiger_data', 'pgtle', 'pg_catalog',
]);
const AUTH_DATA = (table: string) => ['users', 'identities', 'mfa_factors'].includes(table) || /webauthn|passkey/i.test(table);
const AUTH_ORDER = (table: string) => (table === 'users' ? 0 : table === 'identities' ? 1 : 2);

const TYPES = [
  'MATERIALIZED VIEW DATA', 'PUBLICATION TABLES IN SCHEMA', 'PUBLICATION TABLE', 'TABLE DATA', 'SEQUENCE SET', 'SEQUENCE OWNED BY',
  'FK CONSTRAINT', 'DEFAULT ACL', 'ROW SECURITY', 'EVENT TRIGGER', 'MATERIALIZED VIEW', 'FOREIGN TABLE', 'TEXT SEARCH CONFIGURATION',
  'TEXT SEARCH DICTIONARY', 'LARGE OBJECT', 'BLOB DATA', 'SEQUENCE', 'CONSTRAINT', 'PUBLICATION', 'EXTENSION', 'FUNCTION', 'PROCEDURE',
  'AGGREGATE', 'TRIGGER', 'POLICY', 'COMMENT', 'DEFAULT', 'SCHEMA', 'TABLE', 'INDEX', 'VIEW', 'TYPE', 'DOMAIN', 'RULE', 'ACL', 'CAST',
  'COLLATION', 'CONVERSION', 'OPERATOR', 'SERVER', 'USER MAPPING',
];

export interface TocEntry { line: string; type: string; schema: string; name: string }

export function parseToc(listing: string): TocEntry[] {
  const entries: TocEntry[] = [];
  for (const line of listing.split('\n')) {
    if (!line.trim() || line.startsWith(';')) continue;
    const match = /^\d+;\s+\d+\s+\d+\s+(.*)$/.exec(line);
    if (!match) continue;
    const rest = match[1];
    const type = TYPES.find((candidate) => rest.startsWith(`${candidate} `));
    if (!type) continue;
    const [schema = '-', ...nameParts] = rest.slice(type.length + 1).split(' ');
    entries.push({ line, type, schema, name: nameParts.join(' ') });
  }
  return entries;
}

export interface RestorePlan {
  extensions: string[];
  extensionEntries: TocEntry[];
  userSchemas: string[];
  auth: TocEntry[];
  user: TocEntry[];
  userAcl: TocEntry[];
  bridge: TocEntry[];
  buckets: TocEntry[];
  cron: TocEntry[];
  vaultInDump: boolean;
}

export function planRestore(entries: TocEntry[]): RestorePlan {
  const schemaOf = (entry: TocEntry) => (entry.type === 'SCHEMA' ? entry.name.split(' ')[0] : entry.schema);
  const isUser = (schema: string) => schema !== '-' && !MANAGED_SCHEMAS.has(schema) && !schema.startsWith('pg_');
  const userSchemas = [...new Set(entries.map(schemaOf).filter(isUser))].sort();
  const firstWord = (entry: TocEntry) => entry.name.split(' ')[0];
  // DEFAULT ACL is left out: the new project has Supabase's own defaults, and default privileges for
  // Supabase's admin roles cannot be set by the postgres user anyway.
  const isAcl = (entry: TocEntry) => entry.type === 'ACL' || entry.type === 'DEFAULT ACL';
  const commentOnUserSchemaObject = (entry: TocEntry) => entry.type === 'COMMENT' && isUser(entry.schema);
  return {
    extensions: entries.filter((entry) => entry.type === 'EXTENSION').map(firstWord).filter((name) => name !== 'plpgsql').sort(),
    extensionEntries: entries.filter((entry) => entry.type === 'EXTENSION' && firstWord(entry) !== 'plpgsql'),
    userSchemas,
    auth: entries
      .filter((entry) => entry.type === 'TABLE DATA' && entry.schema === 'auth' && AUTH_DATA(firstWord(entry)))
      .sort((a, b) => AUTH_ORDER(firstWord(a)) - AUTH_ORDER(firstWord(b))),
    user: entries.filter((entry) => !isAcl(entry) && entry.type !== 'EXTENSION' && !entry.type.startsWith('PUBLICATION')
      && (isUser(schemaOf(entry)) || commentOnUserSchemaObject(entry))),
    userAcl: entries.filter((entry) => entry.type === 'ACL' && isUser(entry.type === 'ACL' && entry.schema === '-' ? entry.name.replace(/^SCHEMA /, '').split(' ')[0] : entry.schema)),
    bridge: entries.filter((entry) =>
      (entry.type === 'TRIGGER' && (entry.schema === 'auth' || entry.schema === 'storage'))
      || (entry.type === 'POLICY' && entry.schema === 'storage')
      || (entry.type === 'PUBLICATION TABLE' && entry.name.includes('supabase_realtime'))),
    buckets: entries.filter((entry) => entry.type === 'TABLE DATA' && entry.schema === 'storage' && firstWord(entry) === 'buckets'),
    cron: entries.filter((entry) => (entry.type === 'TABLE DATA' && entry.schema === 'cron' && firstWord(entry) === 'job') || (entry.type === 'SEQUENCE SET' && entry.schema === 'cron' && firstWord(entry) === 'jobid_seq')),
    vaultInDump: entries.some((entry) => entry.type === 'TABLE DATA' && entry.schema === 'vault' && firstWord(entry) === 'secrets'),
  };
}

export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;
export const quoteIdent = (value: string) => `"${value.replace(/"/g, '""')}"`;

export interface Rewrite { from: string; to: string; label: string }

export interface StreamResult { rows: Map<string, number>; rewrites: Map<string, number> }

/** pg_restore (selected entries) → rewrite → psql in one transaction. */
export interface TargetColumn { name: string; type: string; nullable: boolean; hasDefault: boolean; generated: boolean }

/** Fills for required columns a newer auth version added, built from the columns the old rows have. */
const FILLS: Record<string, Record<string, (has: (column: string) => boolean) => string | null>> = {
  'auth.identities': {
    provider_id: (has) => (has('identity_data') ? `coalesce("identity_data"::jsonb->>'sub', "user_id")` : has('user_id') ? '"user_id"' : null),
    identity_data: (has) => (has('user_id') ? `jsonb_build_object('sub', "user_id")` : null),
  },
};

/**
 * Builds the INSERT that moves staged rows into the real table, using only the columns both sides
 * have (cast to the target's types), filling known required columns a newer version added, and
 * skipping rows that are already there (so a restore can be run again).
 */
export function stagedInsert(table: string, staged: string, sourceColumns: string[], target: TargetColumn[]): string {
  const byName = new Map(target.map((column) => [column.name, column]));
  const columns: string[] = [];
  const values: string[] = [];
  for (const name of sourceColumns) {
    const column = byName.get(name);
    if (!column || column.generated) continue;
    columns.push(quoteIdent(name));
    values.push(`${quoteIdent(name)}::${column.type}`);
  }
  for (const column of target) {
    if (sourceColumns.includes(column.name) || column.nullable || column.hasDefault || column.generated) continue;
    const fill = FILLS[table]?.[column.name]?.((name) => sourceColumns.includes(name));
    if (!fill) continue;
    columns.push(quoteIdent(column.name));
    values.push(`(${fill})::${column.type}`);
  }
  return `INSERT INTO ${table} (${columns.join(', ')}) SELECT ${values.join(', ')} FROM ${staged} ON CONFLICT DO NOTHING;`;
}

export async function streamRestore(
  file: string,
  entries: TocEntry[],
  env: NodeJS.ProcessEnv,
  rewrites: Rewrite[],
  log: (line: string) => void,
  timeoutMs: number,
  stage: Map<string, TargetColumn[]> = new Map(),
): Promise<StreamResult> {
  const listFile = `${file}.${process.pid}.${Date.now()}.list`;
  fs.writeFileSync(listFile, entries.map((entry) => entry.line).join('\n') + '\n', { mode: 0o600 });
  const restore = spawn('pg_restore', ['--no-owner', '-L', listFile, '-f', '-', file], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  const psql = spawn('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', '-'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let restoreErr = '';
  let psqlErr = '';
  restore.stderr.on('data', (chunk) => { restoreErr += chunk; });
  psql.stderr.on('data', (chunk) => { psqlErr += chunk; for (const line of String(chunk).split('\n')) if (line.trim()) log(line.trim().slice(0, 300)); });
  psql.stdout.on('data', () => undefined);
  psql.stdin.on('error', () => undefined);
  const timer = setTimeout(() => { restore.kill('SIGKILL'); psql.kill('SIGKILL'); }, timeoutMs);
  const rows = new Map<string, number>();
  const counts = new Map<string, number>();
  let copying: string | null = null;
  let staging: { table: string; staged: string; columns: string[] } | null = null;
  const lines = readline.createInterface({ input: restore.stdout, crlfDelay: Infinity });
  let psqlExited = false;
  const psqlClosed = new Promise<number>((resolve) => psql.on('close', (code) => { psqlExited = true; resolve(code ?? 1); }));
  const emit = async (text: string) => {
    if (psqlExited) return;
    if (!psql.stdin.write(`${text}\n`)) await Promise.race([new Promise((resolve) => psql.stdin.once('drain', resolve)), psqlClosed]);
  };
  for await (let line of lines) {
    if (psqlExited) { restore.kill('SIGKILL'); break; }
    // pg_restore 17 writes a setting PostgreSQL 15 and 16 do not know; it is harmless to drop
    if (!copying && /^SET transaction_timeout = /.test(line)) continue;
    if (copying) {
      if (line === '\\.') {
        copying = null;
        if (staging) {
          await emit(line);
          await emit(stagedInsert(staging.table, staging.staged, staging.columns, stage.get(staging.table)!));
          staging = null;
          continue;
        }
      } else rows.set(copying, (rows.get(copying) ?? 0) + 1);
    } else {
      const copy = /^COPY ([^ ]+) \((.*)\) FROM stdin;$/.exec(line) ?? /^COPY ([^ ]+) .*FROM stdin;$/.exec(line);
      if (copy) {
        copying = copy[1];
        rows.set(copying, rows.get(copying) ?? 0);
        if (stage.has(copying) && copy[2] !== undefined) {
          const columns = copy[2].split(', ').map((name) => name.replace(/^"|"$/g, '').replace(/""/g, '"'));
          const staged = `pg_temp.${quoteIdent(`stage_${copying.replace(/\W/g, '_')}`)}`;
          staging = { table: copying, staged, columns };
          await emit(`CREATE TEMP TABLE ${staged.slice(8)} (${columns.map((name) => `${quoteIdent(name)} text`).join(', ')});`);
          line = `COPY ${staged} (${copy[2]}) FROM stdin;`;
        }
      }
    }
    for (const rewrite of rewrites) {
      if (rewrite.from && line.includes(rewrite.from)) {
        const parts = line.split(rewrite.from);
        counts.set(rewrite.label, (counts.get(rewrite.label) ?? 0) + parts.length - 1);
        line = parts.join(rewrite.to);
      }
    }
    await emit(line);
  }
  psql.stdin.end();
  const [restoreCode, psqlCode] = await Promise.all([
    new Promise<number>((resolve) => restore.on('close', (code) => resolve(code ?? 1))),
    psqlClosed,
  ]);
  clearTimeout(timer);
  fs.rmSync(listFile, { force: true });
  if (restoreCode !== 0) throw new Error(`pg_restore could not read the backup: ${lastLines(restoreErr, 6)}`);
  if (psqlCode !== 0) throw new Error(`rolled back: ${lastLines(psqlErr, 8)}`);
  return { rows, rewrites: counts };
}

/** The new project's auth columns, by table, for staged restores across auth versions. */
export async function describeAuthColumns(env: NodeJS.ProcessEnv): Promise<Map<string, TargetColumn[]>> {
  const described = await sql(env, `select coalesce(json_agg(json_build_object('t', table_name, 'n', column_name, 'dt', data_type, 'us', udt_schema, 'un', udt_name,
    'nullable', is_nullable = 'YES', 'def', column_default is not null or is_identity = 'YES', 'gen', is_generated = 'ALWAYS') order by ordinal_position), '[]')
    from information_schema.columns where table_schema = 'auth'`);
  if (described.code !== 0) throw new Error(`Could not read the new project's auth tables: ${lastLines(described.stderr, 2)}`);
  const stage = new Map<string, TargetColumn[]>();
  for (const row of JSON.parse(described.stdout.trim() || '[]') as { t: string; n: string; dt: string; us: string; un: string; nullable: boolean; def: boolean; gen: boolean }[]) {
    const type = row.dt === 'ARRAY' ? `${quoteIdent(row.us)}.${quoteIdent(row.un.slice(1))}[]` : row.dt === 'USER-DEFINED' ? `${quoteIdent(row.us)}.${quoteIdent(row.un)}` : row.dt;
    const key = `auth.${row.t}`;
    stage.set(key, [...(stage.get(key) ?? []), { name: row.n, type, nullable: row.nullable, hasDefault: row.def, generated: row.gen }]);
  }
  return stage;
}

/** One psql session, one transaction; produce() writes SQL and COPY data line by line. */
export async function psqlTransaction(env: NodeJS.ProcessEnv, timeoutMs: number, log: (line: string) => void, produce: (emit: (line: string) => Promise<void>) => Promise<void>) {
  const psql = spawn('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', '-'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  psql.stderr.on('data', (chunk) => { stderr += chunk; for (const line of String(chunk).split('\n')) if (line.trim()) log(line.trim().slice(0, 300)); });
  psql.stdout.on('data', () => undefined);
  psql.stdin.on('error', () => undefined);
  let exited = false;
  const closed = new Promise<number>((resolve) => psql.on('close', (code) => { exited = true; resolve(code ?? 1); }));
  const timer = setTimeout(() => psql.kill('SIGKILL'), timeoutMs);
  const stopped = new Error('psql stopped');
  const emit = async (line: string) => {
    if (exited) throw stopped;
    if (!psql.stdin.write(`${line}\n`)) await Promise.race([new Promise((resolve) => psql.stdin.once('drain', resolve)), closed]);
    if (exited) throw stopped;
  };
  try {
    await produce(emit);
  } catch (error) {
    if (error !== stopped) { psql.kill('SIGKILL'); clearTimeout(timer); throw error; }
  } finally {
    psql.stdin.end();
  }
  const code = await closed;
  clearTimeout(timer);
  if (code !== 0) throw new Error(`rolled back: ${lastLines(stderr, 8)}`);
}

export async function sql(env: NodeJS.ProcessEnv, statement: string, timeoutMs = 120_000) {
  return run('psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-c', statement], { env, timeoutMs });
}


/** SQL text of some entries, to inspect before restoring (for example which roles grants name). */
export async function entriesSql(file: string, entries: TocEntry[]): Promise<string> {
  if (!entries.length) return '';
  const listFile = `${file}.acl.${Date.now()}.list`;
  fs.writeFileSync(listFile, entries.map((entry) => entry.line).join('\n') + '\n', { mode: 0o600 });
  const result = await run('pg_restore', ['-L', listFile, '-f', '-', file], { timeoutMs: 10 * 60_000 });
  fs.rmSync(listFile, { force: true });
  return result.stdout;
}

export interface FullRestoreInput {
  file: string;
  env: NodeJS.ProcessEnv;
  rewrites: Rewrite[];
  vault: { name: string; description: string | null; secret: string }[];
  timeoutMs: number;
  log: (line: string) => void;
}

export async function restoreFull(input: FullRestoreInput) {
  const { file, env, rewrites, log } = input;
  const listing = await run('pg_restore', ['--list', file], { timeoutMs: 10 * 60_000 });
  if (listing.code !== 0) throw new Error(`pg_restore could not read the backup: ${lastLines(listing.stderr, 4)}`);
  const plan = planRestore(parseToc(listing.stdout));
  const report: Record<string, unknown> = { userSchemas: plan.userSchemas, extensions: [] as string[], warnings: [] as string[] };
  const warnings = report.warnings as string[];
  const expected = new Map<string, number>();
  const rewriteTotals = new Map<string, number>();
  const absorb = (result: StreamResult) => {
    for (const [table, count] of result.rows) expected.set(table, count);
    for (const [label, count] of result.rewrites) rewriteTotals.set(label, (rewriteTotals.get(label) ?? 0) + count);
  };

  log(`Found ${plan.userSchemas.length} app schema(s): ${plan.userSchemas.join(', ') || 'none'}.`);

  // 0. App schemas exist before anything lands in them
  for (const schema of plan.userSchemas) {
    const result = await sql(env, `create schema if not exists ${quoteIdent(schema)}`);
    if (result.code !== 0) throw new Error(`Could not create schema ${schema}: ${lastLines(result.stderr, 2)}`);
  }

  // 1. Extensions, in the same schema they had (memory apps often keep vector in public)
  const extensionSql = await entriesSql(file, plan.extensionEntries);
  for (const statement of extensionSql.split('\n').filter((line) => /^CREATE EXTENSION/i.test(line))) {
    const name = /EXTENSION IF NOT EXISTS "?([\w-]+)"?/i.exec(statement)?.[1] ?? statement;
    const result = await sql(env, statement);
    if (result.code === 0) (report.extensions as string[]).push(name);
    else warnings.push(`Extension ${name} could not be switched on (${lastLines(result.stderr, 1)}). Turn it on in Database → Extensions if the app needs it.`);
  }
  if (plan.extensions.length) log(`Extensions on: ${(report.extensions as string[]).join(', ') || 'none'}.`);

  // 2. Logins
  if (plan.auth.length) {
    log(`Step 1 of 4: logins (${plan.auth.map((entry) => entry.name.split(' ')[0]).join(', ')})…`);
    // Auth versions differ between projects: rows go through a staging table and in by column name
    const stage = await describeAuthColumns(env);
    const missingTables = plan.auth.map((entry) => entry.name.split(' ')[0]).filter((table) => !stage.has(`auth.${table}`));
    if (missingTables.length) warnings.push(`The new project has no auth table for: ${missingTables.join(', ')} (older auth version); those rows were left out.`);
    const authEntries = plan.auth.filter((entry) => stage.has(`auth.${entry.name.split(' ')[0]}`));
    absorb(await streamRestore(file, authEntries, env, rewrites, log, input.timeoutMs, stage));
    log('Logins restored, passwords and passkeys included.');
  }

  // 3. App schemas: tables, rows, functions, views, policies, triggers
  log(`Step 2 of 4: app data in ${plan.userSchemas.join(', ')}…`);
  absorb(await streamRestore(file, plan.user.filter((entry) => entry.type !== 'SCHEMA'), env, rewrites, log, input.timeoutMs));
  log('App tables, rows, functions and policies restored.');

  // Grants, in their own step so one odd grant cannot undo the data
  if (plan.userAcl.length) {
    const text = await entriesSql(file, plan.userAcl);
    const named = new Set([...text.matchAll(/\b(?:TO|FROM)\s+("?)([A-Za-z_][\w$]*)\1/g)].map((match) => match[2]).filter((role) => role.toUpperCase() !== 'PUBLIC'));
    const existing = await sql(env, 'select rolname from pg_roles');
    const roles = new Set(existing.stdout.split('\n').map((line) => line.trim()));
    const missing = [...named].filter((role) => !roles.has(role));
    if (missing.length) warnings.push(`Grants left out because these roles do not exist in the new project: ${missing.join(', ')}. Supabase's default grants apply instead.`);
    else {
      try {
        await streamRestore(file, plan.userAcl, env, [], log, input.timeoutMs);
      } catch (error) {
        warnings.push(`The app's grants could not be applied as they were (${(error as Error).message.slice(0, 160)}). Supabase's default grants apply instead.`);
      }
    }
  }

  // 4. Pieces in Supabase's schemas that belong to the app
  const bridge = [...plan.bridge];
  if (plan.buckets.length) {
    const count = await sql(env, 'select count(*) from storage.buckets');
    if (count.code === 0 && count.stdout.trim() === '0') bridge.push(...plan.buckets);
  }
  if (bridge.length) {
    log(`Step 3 of 4: sign-up triggers, storage rules and realtime (${bridge.length} item(s))…`);
    absorb(await streamRestore(file, bridge, env, rewrites, log, input.timeoutMs));
  }

  // 5. Scheduled jobs: separate, so a pg_cron version difference cannot undo the rest
  const jobData = plan.cron.filter((entry) => entry.type === 'TABLE DATA');
  if (jobData.length) {
    log('Step 4 of 4: scheduled jobs…');
    const cronOn = await sql(env, "select count(*) from pg_extension where extname = 'pg_cron'");
    const existing = await sql(env, 'select count(*) from cron.job');
    if (cronOn.stdout.trim() !== '1') warnings.push('The app has scheduled jobs but pg_cron is not on in the new project. Turn it on, then restore again.');
    else if (existing.stdout.trim() !== '0') warnings.push('The new project already has scheduled jobs, so the app\'s jobs were not added (to avoid duplicates).');
    else {
      try {
        absorb(await streamRestore(file, plan.cron, env, rewrites, log, input.timeoutMs));
        const jobs = await sql(env, 'select count(*) from cron.job');
        report.cronJobs = Number(jobs.stdout.trim());
        log(`${report.cronJobs} scheduled job(s) restored.`);
      } catch (error) {
        warnings.push(`Scheduled jobs could not be restored as they were (${(error as Error).message.slice(0, 200)}). The backend map lists them so they can be recreated.`);
      }
    }
  }

  // 6. Vault
  if (input.vault.length) {
    let made = 0;
    for (const entry of input.vault) {
      let value = entry.secret;
      for (const rewrite of rewrites) if (rewrite.from) value = value.split(rewrite.from).join(rewrite.to);
      const statement = `select vault.create_secret(${quoteLiteral(value)}, ${quoteLiteral(entry.name)}, ${entry.description ? quoteLiteral(entry.description) : 'null'})`
        + ` where not exists (select 1 from vault.secrets where name = ${quoteLiteral(entry.name)})`;
      const result = await sql(env, statement);
      if (result.code === 0) made += 1;
      else warnings.push(`Vault secret ${entry.name} could not be created: ${lastLines(result.stderr, 1)}`);
    }
    report.vault = made;
    log(`Vault: ${made} of ${input.vault.length} secret(s) recreated.`);
  } else if (plan.vaultInDump) {
    warnings.push('This backup has Vault secrets, which only the old project can unlock. Use FAILSAFE capture (Read everything) to bring them over.');
  }

  // 7. Row counts
  const counted: { table: string; expected: number; actual: number | null; ok: boolean }[] = [];
  for (const [table, rows] of expected) {
    if (table.startsWith('cron.')) continue;
    const result = await sql(env, `select count(*) from ${table}`);
    const actual = result.code === 0 ? Number(result.stdout.trim()) : null;
    counted.push({ table, expected: rows, actual, ok: actual !== null && actual >= rows });
  }
  report.tables = counted;
  report.rewrites = Object.fromEntries(rewriteTotals);
  const bad = counted.filter((row) => !row.ok);
  log(bad.length ? `Row counts differ for: ${bad.map((row) => row.table).join(', ')}` : `Row counts match for all ${counted.length} table(s).`);
  if (rewriteTotals.size) log(`Re-pointed to the new project: ${[...rewriteTotals].map(([label, count]) => `${label} ×${count}`).join(', ')}.`);
  for (const warning of warnings) log(`Note: ${warning}`);
  return report;
}

export function describeDumpFile(file: string) {
  return { file: path.basename(file), bytes: fs.statSync(file).size };
}

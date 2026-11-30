/**
 * Database: bring a Lovable Cloud backend into a Supabase project the owner controls.
 *
 * Two sources, never mixed:
 *  - Lovable's native database export (pg_dump custom format, "PGDMP"): schema,
 *    rows and auth users, restored with pg_restore in single transactions.
 *  - A FAILSAFE recovery set (zip with MANIFEST.json, kind shpbl.failsafe.backup):
 *    schema from the repository's supabase/migrations, rows through FAILSAFE's own
 *    restore.mjs, which verifies every file before writing.
 *
 * Nothing here runs on its own. Every write to a database is a job behind an
 * explicit approval whose phrase names the target project, every step is
 * audited, and credentials are stored encrypted and passed to tools through the
 * environment, not arguments.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { config } from './config.js';
import { projectDir, readMeta, writeMeta } from './projects.js';
import { deleteSecret, getSecret, secretInfo, setSecret } from './secrets.js';
import { HttpError, lastLines, newId, readJsonFile, run, sha256, writeJsonFile } from './util.js';

export interface DbSource {
  id: string;
  kind: 'pgdump' | 'failsafe' | 'failsafe-plan' | 'sql' | 'unknown';
  filename: string;
  bytes: number;
  sha256: string;
  uploadedAt: string;
  inspection: Record<string, unknown> | null;
}

const sourcesDir = (projectId: string) => path.join(config.dataDir, 'db-sources', projectId);
const sourcesIndex = (projectId: string) => path.join(sourcesDir(projectId), 'index.json');
const listSources = (projectId: string) => readJsonFile<DbSource[]>(sourcesIndex(projectId), []);
const saveSources = (projectId: string, sources: DbSource[]) => writeJsonFile(sourcesIndex(projectId), sources);

async function which(tool: string): Promise<string | null> {
  const result = await run(process.platform === 'win32' ? 'where' : 'which', [tool], { timeoutMs: 5000 });
  return result.code === 0 ? result.stdout.trim().split('\n')[0] : null;
}

export async function databaseInfo(projectId: string) {
  const meta = readMeta(projectId);
  const [pgRestore, psql, unzip] = await Promise.all([which('pg_restore'), which('psql'), which('unzip')]);
  const targetUrl = meta.database?.targetUrl ?? null;
  return {
    detected: meta.profile?.supabase ?? null,
    lovable: meta.profile?.lovable ?? false,
    target: {
      url: targetUrl,
      projectRef: targetUrl ? refFromUrl(targetUrl) : null,
      serviceKey: secretInfo(`db.${projectId}.serviceKey`),
      dbUrl: secretInfo(`db.${projectId}.dbUrl`),
    },
    sources: listSources(projectId),
    tools: { pg_restore: pgRestore, psql, unzip, node: process.execPath },
    paths: {
      native: 'Lovable native export (pg_dump file): restore schema, rows and auth users with pg_restore.',
      failsafe: 'FAILSAFE recovery set (zip): apply supabase/migrations, then FAILSAFE restore.mjs for rows. Auth users and storage files are not in FAILSAFE v1 sets.',
    },
  };
}

function refFromUrl(url: string): string {
  const parsed = new URL(url);
  return parsed.hostname === '127.0.0.1' ? `local-${parsed.port}` : parsed.hostname.split('.')[0];
}

export function setTarget(projectId: string, input: { url?: string; serviceKey?: string; dbUrl?: string; clear?: boolean }) {
  const meta = readMeta(projectId);
  if (input.clear) {
    deleteSecret(`db.${projectId}.serviceKey`);
    deleteSecret(`db.${projectId}.dbUrl`);
    writeMeta({ ...meta, database: null });
    return;
  }
  if (input.url) {
    const url = new URL(input.url);
    // Test hook: a local stand-in Data API on loopback, only when explicitly enabled
    const localTest = process.env.WORKBENCH_TEST_ALLOW_LOCAL_DB === '1' && url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if (!localTest && (url.protocol !== 'https:' || !/^[a-z0-9]{8,40}\.supabase\.co$/.test(url.hostname))) {
      throw new HttpError(400, 'Target must be a Supabase project URL like https://<ref>.supabase.co', 'invalid');
    }
    const sourceRef = meta.profile?.supabase?.projectRef;
    if (sourceRef && sourceRef === refFromUrl(url.origin)) {
      throw new HttpError(400, 'That is the source project (the Lovable Cloud backend). Pick the new project you own as the target.', 'same_project');
    }
    writeMeta({ ...meta, database: { targetUrl: url.origin, configuredAt: new Date().toISOString() } });
  }
  if (input.serviceKey) setSecret(`db.${projectId}.serviceKey`, input.serviceKey.trim());
  if (input.dbUrl) {
    const parsed = new URL(input.dbUrl.trim());
    if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new HttpError(400, 'Database URL must start with postgresql://', 'invalid');
    setSecret(`db.${projectId}.dbUrl`, input.dbUrl.trim());
  }
}

/* ------------------------------------------------------------------ uploads */

export async function uploadSource(projectId: string, req: IncomingMessage, filenameHeader: string): Promise<DbSource> {
  const filename = path.basename(filenameHeader || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'upload.bin';
  const id = newId('src');
  const dir = path.join(sourcesDir(projectId), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, filename);
  const out = fs.createWriteStream(target, { mode: 0o600 });
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of req) {
      bytes += (chunk as Buffer).length;
      if (bytes > config.maxUploadBytes) throw new HttpError(413, `Upload is larger than ${Math.round(config.maxUploadBytes / 1048576)} MB`, 'too_large');
      hash.update(chunk as Buffer);
      if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const head = Buffer.alloc(8);
  const fd = fs.openSync(target, 'r');
  fs.readSync(fd, head, 0, 8, 0);
  fs.closeSync(fd);
  let kind: DbSource['kind'] = 'unknown';
  if (head.subarray(0, 5).toString('latin1') === 'PGDMP') kind = 'pgdump';
  else if (head[0] === 0x50 && head[1] === 0x4b) kind = 'failsafe';
  else if (/\.sql$/i.test(filename)) kind = 'sql';
  const source: DbSource = { id, kind, filename, bytes, sha256: hash.digest('hex'), uploadedAt: new Date().toISOString(), inspection: null };
  source.inspection = await inspect(projectId, source).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  if (source.kind === 'failsafe' && (source.inspection as { plan?: boolean })?.plan) source.kind = 'failsafe-plan';
  saveSources(projectId, [...listSources(projectId), source]);
  return source;
}

function sourceFile(projectId: string, source: DbSource) {
  return path.join(sourcesDir(projectId), source.id, source.filename);
}

function findFile(root: string, name: string, depth = 3): string | null {
  if (depth < 0) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = findFile(full, name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

interface FailsafeManifest {
  kind?: string;
  version?: number;
  label?: string;
  tables?: Array<{ table: string; rows: number; checksum: string; truncated?: boolean; parts?: Array<{ checksum: string; rows: number }> }>;
  total_rows?: number;
  errors?: string[];
}

async function inspect(projectId: string, source: DbSource): Promise<Record<string, unknown>> {
  const file = sourceFile(projectId, source);
  if (source.kind === 'pgdump') {
    const pgRestore = await which('pg_restore');
    if (!pgRestore) return { ok: false, error: 'pg_restore is not installed on this machine (install PostgreSQL client tools 15 or newer).' };
    const listed = await run('pg_restore', ['--list', file], { timeoutMs: 120_000 });
    if (listed.code !== 0) return { ok: false, error: lastLines(listed.stderr, 4) };
    const entries = listed.stdout.split('\n').filter((line) => line && !line.startsWith(';'));
    const tableData = entries.filter((line) => / TABLE DATA /.test(line));
    const bySchema: Record<string, number> = {};
    for (const line of tableData) {
      const schema = / TABLE DATA (\S+) /.exec(line)?.[1] ?? '?';
      bySchema[schema] = (bySchema[schema] ?? 0) + 1;
    }
    return {
      ok: true,
      entries: entries.length,
      tableDataBySchema: bySchema,
      hasAuthUsers: tableData.some((line) => / TABLE DATA auth users /.test(line)),
      hasStorageObjects: tableData.some((line) => / TABLE DATA storage objects /.test(line)),
      note: 'storage.objects rows are file records only; the file bytes live in Supabase Storage and are copied separately.',
    };
  }
  if (source.kind === 'failsafe') {
    if (!(await which('unzip'))) return { ok: false, error: 'unzip is not installed on this machine.' };
    const extracted = path.join(path.dirname(file), 'extracted');
    fs.mkdirSync(extracted, { recursive: true });
    const unzipped = await run('unzip', ['-q', '-o', file, '-d', extracted], { timeoutMs: 300_000 });
    if (unzipped.code !== 0) return { ok: false, error: lastLines(unzipped.stderr, 4) };
    const manifestPath = findFile(extracted, 'MANIFEST.json');
    if (!manifestPath) return { ok: false, error: 'No MANIFEST.json in this zip, so it is not a FAILSAFE recovery set.' };
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as FailsafeManifest;
    const folder = path.dirname(manifestPath);
    const restoreScript = path.join(folder, 'restore.mjs');
    if (manifest.kind !== 'shpbl.failsafe.backup') return { ok: false, error: `MANIFEST kind is ${manifest.kind ?? 'missing'}, expected shpbl.failsafe.backup` };
    const isPlan = fs.existsSync(path.join(folder, 'DOWNLOAD-PLAN.json'));
    // Verify every table file against the manifest's SHA-256 values
    const expected = new Map<string, string>();
    for (const table of manifest.tables ?? []) {
      for (const part of table.parts?.length ? table.parts : [{ checksum: table.checksum, rows: table.rows }]) expected.set(part.checksum, table.table);
    }
    const seen = new Set<string>();
    for (const name of fs.readdirSync(folder)) {
      if (!name.endsWith('.json') || name === 'MANIFEST.json') continue;
      const digest = sha256(fs.readFileSync(path.join(folder, name)));
      if (expected.has(digest)) seen.add(digest);
    }
    const missing = [...expected.keys()].filter((digest) => !seen.has(digest)).length;
    return {
      ok: missing === 0 && fs.existsSync(restoreScript),
      plan: isPlan,
      label: manifest.label ?? null,
      version: manifest.version ?? null,
      tables: (manifest.tables ?? []).map((table) => ({ table: table.table, rows: table.rows, truncated: Boolean(table.truncated) })),
      totalRows: manifest.total_rows ?? null,
      filesVerified: seen.size,
      filesMissingOrAltered: missing,
      manifestErrors: manifest.errors ?? [],
      restoreScript: fs.existsSync(restoreScript) ? { path: path.relative(path.dirname(file), restoreScript), sha256: sha256(fs.readFileSync(restoreScript)) } : null,
      note: 'FAILSAFE v1 carries public-table rows. Auth users with passwords and storage file bytes are not included.',
    };
  }
  return { ok: source.kind === 'sql', note: source.kind === 'sql' ? 'Plain SQL file.' : 'Unrecognised file type.' };
}

export function getSource(projectId: string, sourceId: string): DbSource {
  const source = listSources(projectId).find((item) => item.id === sourceId);
  if (!source) throw new HttpError(404, 'No such upload', 'not_found');
  return source;
}

export function deleteSource(projectId: string, sourceId: string) {
  getSource(projectId, sourceId);
  fs.rmSync(path.join(sourcesDir(projectId), sourceId), { recursive: true, force: true });
  saveSources(projectId, listSources(projectId).filter((item) => item.id !== sourceId));
}

/* ------------------------------------------------------------------- steps */

function pgEnv(dbUrl: string): NodeJS.ProcessEnv {
  const url = new URL(dbUrl);
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.replace(/^\//, '') || 'postgres',
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'require',
    PGCONNECT_TIMEOUT: '15',
  };
}

export function targetRef(projectId: string): string {
  const url = readMeta(projectId).database?.targetUrl;
  if (!url) throw new HttpError(412, 'Set the target Supabase project first.', 'no_target');
  return refFromUrl(url);
}

export function planStep(projectId: string, step: string, sourceId: string | null): { summary: string[]; phrase: string } {
  const ref = targetRef(projectId);
  const meta = readMeta(projectId);
  if (step === 'apply_migrations') {
    const migrations = meta.profile?.supabase?.migrations ?? [];
    if (migrations.length === 0) throw new HttpError(409, 'This repository has no supabase/migrations files.', 'no_migrations');
    return {
      summary: [
        `Apply ${migrations.length} SQL migration(s) from supabase/migrations to Supabase project ${ref}, in filename order, in one transaction.`,
        `First: ${migrations[0]}. Last: ${migrations[migrations.length - 1]}.`,
        'If any statement fails, nothing is kept.',
      ],
      phrase: `apply to ${ref}`,
    };
  }
  if (!sourceId) throw new HttpError(400, 'Pick an uploaded backup first.', 'invalid');
  const source = getSource(projectId, sourceId);
  if (step === 'restore_pgdump') {
    if (source.kind !== 'pgdump') throw new HttpError(409, 'That upload is not a pg_dump file.', 'wrong_kind');
    const info = source.inspection as { tableDataBySchema?: Record<string, number>; hasAuthUsers?: boolean } | null;
    return {
      summary: [
        `Restore ${source.filename} into Supabase project ${ref}.`,
        info?.hasAuthUsers ? 'Pass 1: auth.users and auth.identities rows (password hashes included, so nobody has to reset a password), one transaction. Users go first because app tables usually reference them.' : 'The export has no auth users to restore.',
        `Pass 2: schema and rows of the public schema (${info?.tableDataBySchema?.public ?? 0} tables with data), one transaction, stops at the first error.`,
        'Restore into an empty project. Existing objects with the same names make the transaction fail and roll back.',
      ],
      phrase: `restore into ${ref}`,
    };
  }
  if (step === 'restore_failsafe') {
    if (source.kind !== 'failsafe') throw new HttpError(409, 'That upload is not a FAILSAFE recovery set.', 'wrong_kind');
    const info = source.inspection as { ok?: boolean; tables?: unknown[]; totalRows?: number } | null;
    if (!info?.ok) throw new HttpError(409, 'The recovery set did not verify. Fix that before restoring.', 'unverified');
    return {
      summary: [
        `Restore ${info.totalRows ?? '?'} rows across ${info.tables?.length ?? '?'} tables into Supabase project ${ref} with FAILSAFE restore.mjs.`,
        'FAILSAFE re-verifies every file against MANIFEST.json and refuses to write if a byte differs. A dry run runs first.',
        'The schema must already exist (apply the migrations step first).',
      ],
      phrase: `restore into ${ref}`,
    };
  }
  throw new HttpError(400, 'Unknown database step', 'invalid');
}

export async function runStep(projectId: string, step: string, sourceId: string | null, log: (line: string) => void): Promise<Record<string, unknown>> {
  const ref = targetRef(projectId);
  if (step === 'apply_migrations') {
    const dbUrl = getSecret(`db.${projectId}.dbUrl`);
    if (!dbUrl) throw new HttpError(412, 'Add the target database connection string first.', 'no_db_url');
    if (!(await which('psql'))) throw new HttpError(412, 'psql is not installed on this machine.', 'missing_tool');
    const dir = path.join(projectDir(projectId), 'supabase', 'migrations');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
    const args = ['-v', 'ON_ERROR_STOP=1', '--single-transaction', '-q', ...files.flatMap((name) => ['-f', path.join(dir, name)])];
    log(`Applying ${files.length} migration(s) to ${ref}…`);
    const result = await run('psql', args, { env: pgEnv(dbUrl), timeoutMs: 15 * 60_000, onLine: (line) => line.trim() && log(line) });
    if (result.code !== 0) throw new Error(`psql failed: ${lastLines(result.stderr, 6)}`);
    log('Migrations applied. If you later use the Supabase CLI, mark them applied with `supabase migration repair --status applied`.');
    return { applied: files.length };
  }
  const source = getSource(projectId, sourceId ?? '');
  const file = sourceFile(projectId, source);
  if (step === 'restore_pgdump') {
    const dbUrl = getSecret(`db.${projectId}.dbUrl`);
    if (!dbUrl) throw new HttpError(412, 'Add the target database connection string first.', 'no_db_url');
    const env = pgEnv(dbUrl);
    const base = ['--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error', '--dbname', env.PGDATABASE ?? 'postgres'];
    const info = source.inspection as { hasAuthUsers?: boolean } | null;
    // Users first: app tables such as profiles usually have foreign keys to auth.users
    if (info?.hasAuthUsers) {
      log('Pass 1: auth users and identities…');
      // An explicit restore list keeps users ahead of identities (pg_dump stores them alphabetically,
      // which would load identities first and break their foreign key)
      const listed = await run('pg_restore', ['--list', file], { timeoutMs: 120_000 });
      const lines = listed.stdout.split('\n');
      const pick = (table: string) => lines.filter((line) => new RegExp(` TABLE DATA auth ${table} `).test(line));
      const listFile = path.join(path.dirname(file), 'auth-users.list');
      fs.writeFileSync(listFile, [...pick('users'), ...pick('identities')].join('\n') + '\n', { mode: 0o600 });
      const first = await run('pg_restore', [...base, '--data-only', '-L', listFile, file], { env, timeoutMs: 30 * 60_000, onLine: (line) => line.trim() && log(line) });
      if (first.code !== 0) throw new Error(`pg_restore (auth users) failed and was rolled back: ${lastLines(first.stderr, 8)}`);
      log('Auth users restored.');
    }
    log('Pass 2: public schema and rows…');
    const second = await run('pg_restore', [...base, '--schema=public', file], { env, timeoutMs: 60 * 60_000, onLine: (line) => line.trim() && log(line) });
    if (second.code !== 0) {
      throw new Error(`pg_restore (public) failed and was rolled back${info?.hasAuthUsers ? ' (auth users from pass 1 stay restored)' : ''}: ${lastLines(second.stderr, 8)}`);
    }
    log('Public schema and rows restored.');
    return { restored: true, authUsers: Boolean(info?.hasAuthUsers) };
  }
  if (step === 'restore_failsafe') {
    const serviceKey = getSecret(`db.${projectId}.serviceKey`);
    const url = readMeta(projectId).database?.targetUrl;
    if (!serviceKey || !url) throw new HttpError(412, 'Add the target URL and service role key first.', 'no_service_key');
    const script = findFile(path.join(path.dirname(file), 'extracted'), 'restore.mjs');
    if (!script) throw new Error('restore.mjs is missing from the recovery set.');
    const inspection = source.inspection as { restoreScript?: { sha256: string } } | null;
    if (inspection?.restoreScript?.sha256 && sha256(fs.readFileSync(script)) !== inspection.restoreScript.sha256) {
      throw new Error('restore.mjs changed after upload. Upload the recovery set again.');
    }
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: serviceKey, HTTPS_PROXY: process.env.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS };
    log('FAILSAFE dry run (verifies every file, writes nothing)…');
    const dry = await run(process.execPath, [script, '--dry-run'], { cwd: path.dirname(script), env, timeoutMs: 10 * 60_000, onLine: (line) => line.trim() && log(line) });
    if (dry.code !== 0) throw new Error(`FAILSAFE dry run failed: ${lastLines(dry.stderr || dry.stdout, 8)}`);
    log(`FAILSAFE restore into ${ref}…`);
    const real = await run(process.execPath, [script], { cwd: path.dirname(script), env, timeoutMs: 60 * 60_000, onLine: (line) => line.trim() && log(line) });
    if (real.code !== 0) throw new Error(`FAILSAFE restore failed: ${lastLines(real.stderr || real.stdout, 8)}`);
    return { restored: true, output: lastLines(real.stdout, 12) };
  }
  throw new HttpError(400, 'Unknown database step', 'invalid');
}

/** Row counts on the target through the Data API, compared with a FAILSAFE manifest. */
export async function verifyRows(projectId: string, sourceId: string): Promise<Array<{ table: string; expected: number; actual: number | null; ok: boolean }>> {
  const source = getSource(projectId, sourceId);
  const serviceKey = getSecret(`db.${projectId}.serviceKey`);
  const url = readMeta(projectId).database?.targetUrl;
  if (!serviceKey || !url) throw new HttpError(412, 'Add the target URL and service role key first.', 'no_service_key');
  const tables = ((source.inspection as { tables?: Array<{ table: string; rows: number }> } | null)?.tables ?? []);
  const results = [];
  for (const table of tables) {
    let actual: number | null = null;
    try {
      const res = await fetch(`${url}/rest/v1/${encodeURIComponent(table.table)}?select=*`, {
        method: 'HEAD',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Prefer: 'count=exact', Range: '0-0' },
        signal: AbortSignal.timeout(20_000),
      });
      const range = res.headers.get('content-range');
      actual = range ? Number(range.split('/')[1]) : null;
    } catch {
      actual = null;
    }
    results.push({ table: table.table, expected: table.rows, actual, ok: actual === table.rows });
  }
  return results;
}

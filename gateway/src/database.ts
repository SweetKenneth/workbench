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
 * Backups arrive by upload or by a download link the server fetches itself (large
 * exports never have to pass through a phone). Either way the file is hashed as it
 * streams to disk and refused if the disk would run low.
 *
 * Nothing here runs on its own. Every write to a database is a job behind an
 * explicit approval whose phrase names the target project, every step is
 * audited, and credentials are stored encrypted and passed to tools through the
 * environment, not arguments.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { config } from './config.js';
import { projectDir, readMeta, writeMeta } from './projects.js';
import { deleteSecret, getSecret, secretInfo, setSecret } from './secrets.js';
import { HttpError, lastLines, newId, readJsonFile, run, sha256, writeJsonFile } from './util.js';
import { parseToc, planRestore, restoreFull } from './restore.js';
import { buildRewrites } from './rewrites.js';
import { vaultSecrets } from './capture.js';
import { inspectKit, isKitManifest, kitDir, materializeImport, restoreKit } from './kit.js';

export interface DbSource {
  id: string;
  kind: 'pgdump' | 'failsafe' | 'failsafe-plan' | 'failsafe2' | 'sql' | 'unknown';
  filename: string;
  bytes: number;
  sha256: string;
  uploadedAt: string;
  inspection: Record<string, unknown> | null;
  /** FAILSAFE kit backup id, when the source is one. */
  label?: string;
  /** Set when the export arrived wrapped in a zip and was unwrapped on arrival. */
  unpackedFrom?: { filename: string; bytes: number; sha256: string; otherFiles: number };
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

export function refFromUrl(url: string): string {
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
    // The guard is against the Lovable Cloud backend; a project you made yourself already uses its target
    if (sourceRef && sourceRef === refFromUrl(url.origin) && meta.ownBackend?.ref !== sourceRef) {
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

const GB = 1024 * 1024 * 1024;

function freeBytes(dir: string): number {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

/** Refuse before writing when the file would leave less than 2 GB free (5 GB when the size is unknown). */
function assertRoom(projectId: string, expected: number | null) {
  const free = freeBytes(sourcesDir(projectId));
  const needed = expected !== null ? expected + 2 * GB : 5 * GB;
  if (free < needed) {
    throw new HttpError(507, `Not enough disk space: ${(free / GB).toFixed(1)} GB free, ${(needed / GB).toFixed(1)} GB needed. Delete old backups here or grow the Volume.`, 'no_space');
  }
}

function cleanFilename(raw: string) {
  return path.basename(raw || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'upload.bin';
}

async function storeSource(
  projectId: string,
  chunks: AsyncIterable<Uint8Array>,
  rawFilename: string,
  expected: number | null,
  progress?: (bytes: number) => void,
  log: (line: string) => void = () => undefined,
): Promise<DbSource> {
  const filename = cleanFilename(rawFilename);
  if (expected !== null && expected > config.maxUploadBytes) {
    throw new HttpError(413, `File is larger than ${Math.round(config.maxUploadBytes / 1048576)} MB (WORKBENCH_MAX_UPLOAD_MB)`, 'too_large');
  }
  assertRoom(projectId, expected);
  const id = newId('src');
  const dir = path.join(sourcesDir(projectId), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, filename);
  const out = fs.createWriteStream(target, { mode: 0o600 });
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let checkedAt = 0;
  try {
    for await (const chunk of chunks) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > config.maxUploadBytes) throw new HttpError(413, `File is larger than ${Math.round(config.maxUploadBytes / 1048576)} MB (WORKBENCH_MAX_UPLOAD_MB)`, 'too_large');
      if (bytes - checkedAt > 256 * 1024 * 1024) {
        checkedAt = bytes;
        if (freeBytes(dir) < GB) throw new HttpError(507, 'Stopped: the disk is down to 1 GB free. Nothing was kept.', 'no_space');
        progress?.(bytes);
      }
      hash.update(buffer);
      if (!out.write(buffer)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  if (expected !== null && bytes !== expected) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new HttpError(502, `Transfer ended early: got ${bytes} of ${expected} bytes. Nothing was kept.`, 'incomplete');
  }
  const head = Buffer.alloc(8);
  const fd = fs.openSync(target, 'r');
  fs.readSync(fd, head, 0, 8, 0);
  fs.closeSync(fd);
  let kind: DbSource['kind'] = 'unknown';
  if (head.subarray(0, 5).toString('latin1') === 'PGDMP') kind = 'pgdump';
  else if (head[0] === 0x50 && head[1] === 0x4b) kind = 'failsafe';
  else if (/\.sql$/i.test(filename)) kind = 'sql';
  let source: DbSource = { id, kind, filename, bytes, sha256: hash.digest('hex'), uploadedAt: new Date().toISOString(), inspection: null };
  if (kind === 'failsafe') source = await unwrapExportZip(dir, source);
  if (kind === 'unknown' && bytes < 64 * 1024 * 1024 && head[0] === 0x7b) {
    let parsed: { kind?: string } | null = null;
    try { parsed = JSON.parse(fs.readFileSync(target, 'utf8')); } catch { parsed = null; }
    if (parsed?.kind === 'shpbl.failsafe.import') {
      try {
        await materializeImport(dir, parsed as never, log);
      } catch (error) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }
      fs.rmSync(target, { force: true });
      const manifest = JSON.parse(fs.readFileSync(path.join(kitDir(dir), 'MANIFEST.json'), 'utf8'));
      source = { ...source, kind: 'failsafe2', filename: 'backup', label: manifest.id } as DbSource;
    }
  }
  source.inspection = await inspect(projectId, source).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  if (source.kind === 'failsafe' && (source.inspection as { plan?: boolean })?.plan) source.kind = 'failsafe-plan';
  saveSources(projectId, [...listSources(projectId), source]);
  return source;
}

async function hashFile(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function startsWithPgdmp(file: string): boolean {
  const head = Buffer.alloc(5);
  const fd = fs.openSync(file, 'r');
  try {
    return fs.readSync(fd, head, 0, 5, 0) === 5 && head.toString('latin1') === 'PGDMP';
  } finally {
    fs.closeSync(fd);
  }
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Lovable's storage hands the database export out wrapped in a zip
 * ("bucket-database_export_…-files.zip"). A zip without a FAILSAFE MANIFEST.json that holds a
 * pg_dump archive is unwrapped here, and the archive becomes the source.
 */
async function unwrapExportZip(dir: string, source: DbSource): Promise<DbSource> {
  if (!(await which('unzip'))) return source;
  const zip = path.join(dir, source.filename);
  const extracted = path.join(dir, 'unwrap');
  fs.mkdirSync(extracted, { recursive: true, mode: 0o700 });
  try {
    const unzipped = await run('unzip', ['-q', '-o', zip, '-d', extracted], { timeoutMs: 60 * 60_000 });
    if (unzipped.code !== 0) return source;
    const files = walkFiles(extracted);
    const manifestFile = files.find((file) => path.basename(file) === 'MANIFEST.json');
    if (manifestFile) {
      let manifest: unknown = null;
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { manifest = null; }
      if (!isKitManifest(manifest)) return source;
      fs.renameSync(path.dirname(manifestFile), kitDir(dir));
      fs.rmSync(zip, { force: true });
      return { ...source, kind: 'failsafe2', filename: 'backup', label: manifest.id, unpackedFrom: { filename: source.filename, bytes: source.bytes, sha256: source.sha256, otherFiles: files.length } };
    }
    const dumps = files.filter(startsWithPgdmp).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    if (!dumps.length) return { ...source, kind: 'unknown' };
    const inner = dumps[0];
    const filename = cleanFilename(path.basename(inner));
    const target = path.join(dir, filename === source.filename ? `export-${filename}` : filename);
    fs.renameSync(inner, target);
    fs.rmSync(zip, { force: true });
    return {
      ...source,
      kind: 'pgdump',
      filename: path.basename(target),
      bytes: fs.statSync(target).size,
      sha256: await hashFile(target),
      unpackedFrom: { filename: source.filename, bytes: source.bytes, sha256: source.sha256, otherFiles: files.length - 1 },
    };
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
  }
}

/** Takes a file already on this disk (a FAILSAFE full copy) as a backup source, moving it in place. */
export async function adoptSourceFile(projectId: string, file: string, filename: string): Promise<DbSource> {
  const id = newId('src');
  const dir = path.join(sourcesDir(projectId), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, cleanFilename(filename));
  fs.renameSync(file, target);
  const source: DbSource = { id, kind: startsWithPgdmp(target) ? 'pgdump' : 'unknown', filename: path.basename(target), bytes: fs.statSync(target).size, sha256: await hashFile(target), uploadedAt: new Date().toISOString(), inspection: null };
  source.inspection = await inspect(projectId, source).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  saveSources(projectId, [...listSources(projectId), source]);
  return source;
}

export async function uploadSource(projectId: string, req: IncomingMessage, filenameHeader: string): Promise<DbSource> {
  const length = Number(req.headers['content-length']);
  return storeSource(projectId, req, filenameHeader, Number.isFinite(length) && length > 0 ? length : null);
}

/* ------------------------------------------------------------ download links */

/** Addresses the server must never fetch from: itself, its private networks and the tailnet. */
export function isBlockedAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isBlockedAddress(lower.slice(7));
  return lower === '::' || lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('ff');
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'That is not a valid link.', 'invalid');
  }
  // Test hook only (scripts/test): lets the test suite serve files from 127.0.0.1 over http.
  if (process.env.WORKBENCH_TEST_ALLOW_LOCAL_LINKS === '1' && url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
  if (url.protocol !== 'https:') throw new HttpError(400, 'Only https:// links are accepted.', 'invalid');
  if (url.username || url.password) throw new HttpError(400, 'Links with a username or password are not accepted.', 'invalid');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
  if (!addresses.length || addresses.some(isBlockedAddress)) throw new HttpError(400, 'That link points at a private address, which the server will not fetch.', 'blocked');
  return url;
}

function filenameFrom(response: Response, url: URL) {
  const disposition = response.headers.get('content-disposition') ?? '';
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  const fromHeader = star ? decodeURIComponent(star[1].trim()) : plain?.[1];
  return fromHeader || decodeURIComponent(url.pathname.split('/').pop() || '') || 'download.bin';
}

function describeNetError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  return cause?.code || cause?.message || (error instanceof Error ? error.message : String(error));
}

/** Turns a mid-transfer network failure into a plain message (storeSource removes the partial file). */
async function* guardStream(chunks: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  try {
    yield* chunks;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `The download was cut off (${describeNetError(error)}). Nothing was kept; try the link again.`, 'download_failed');
  }
}

/** Fetches a backup from a public https link straight onto the server (runs as a job). */
export async function downloadSource(projectId: string, rawUrl: string, log: (line: string) => void): Promise<{ source: DbSource }> {
  let url = await assertPublicUrl(rawUrl);
  let response: Response | null = null;
  for (let hop = 0; hop <= 5; hop += 1) {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(config.restoreMaxMinutes * 60_000) }).catch((error) => {
      throw new HttpError(502, `Could not reach ${url.hostname}: ${describeNetError(error)}. Nothing was kept.`, 'download_failed');
    });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      url = await assertPublicUrl(new URL(response.headers.get('location')!, url).toString());
      continue;
    }
    break;
  }
  if (!response || !response.ok || !response.body) {
    const status = response?.status ?? 0;
    const hint = status === 400 || status === 401 || status === 403 ? ' The link may have expired: copy a fresh one and try again.' : '';
    throw new HttpError(502, `The link answered ${status || 'with nothing'}.${hint}`, 'download_failed');
  }
  const length = Number(response.headers.get('content-length'));
  const expected = Number.isFinite(length) && length > 0 ? length : null;
  const filename = filenameFrom(response, url);
  log(`Downloading ${filename}${expected ? ` (${(expected / GB).toFixed(2)} GB)` : ''} from ${url.hostname}…`);
  const started = Date.now();
  const source = await storeSource(projectId, guardStream(response.body as unknown as AsyncIterable<Uint8Array>), filename, expected, (bytes) => {
    const seconds = Math.max(1, (Date.now() - started) / 1000);
    const share = expected ? ` (${Math.round((bytes / expected) * 100)}%)` : '';
    log(`${(bytes / GB).toFixed(2)} GB${share}, ${(bytes / 1048576 / seconds).toFixed(0)} MB/s`);
  }, log);
  log(`Saved and checked: ${source.filename}, ${(source.bytes / GB).toFixed(2)} GB, sha256 ${source.sha256.slice(0, 12)}…`);
  return { source };
}

export function kitSourceDir(projectId: string, sourceId: string): string {
  const source = getSource(projectId, sourceId);
  if (source.kind !== 'failsafe2') throw new HttpError(409, 'That is not a FAILSAFE v2 backup.', 'wrong_kind');
  return path.join(sourcesDir(projectId), source.id);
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
  if (source.kind === 'failsafe2') return inspectKit(path.dirname(file));
  if (source.kind === 'pgdump') {
    const pgRestore = await which('pg_restore');
    if (!pgRestore) return { ok: false, error: 'pg_restore is not installed on this machine (install PostgreSQL client tools 15 or newer).' };
    const listed = await run('pg_restore', ['--list', file], { timeoutMs: 10 * 60_000 });
    if (listed.code !== 0) return { ok: false, error: lastLines(listed.stderr, 4) };
    const entries = listed.stdout.split('\n').filter((line) => line && !line.startsWith(';'));
    const tableData = entries.filter((line) => / TABLE DATA /.test(line));
    const bySchema: Record<string, number> = {};
    for (const line of tableData) {
      const schema = / TABLE DATA (\S+) /.exec(line)?.[1] ?? '?';
      bySchema[schema] = (bySchema[schema] ?? 0) + 1;
    }
    const plan = planRestore(parseToc(listed.stdout));
    return {
      ok: true,
      entries: entries.length,
      tableDataBySchema: bySchema,
      appSchemas: plan.userSchemas,
      extensions: plan.extensions,
      authTables: plan.auth.map((entry) => entry.name.split(' ')[0]),
      appPiecesInSupabaseSchemas: plan.bridge.length,
      scheduledJobs: plan.cron.some((entry) => entry.type === 'TABLE DATA'),
      vaultInDump: plan.vaultInDump,
      hasAuthUsers: tableData.some((line) => / TABLE DATA auth users /.test(line)),
      hasStorageObjects: tableData.some((line) => / TABLE DATA storage objects /.test(line)),
      note: 'storage.objects rows are file records only; the file bytes live in Supabase Storage and are copied separately.',
    };
  }
  if (source.kind === 'failsafe') {
    if (!(await which('unzip'))) return { ok: false, error: 'unzip is not installed on this machine. Run the server installer again (it adds unzip), then remove this file and add it again.' };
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
  if (/\.zip$/i.test(source.filename)) return { ok: false, error: 'This zip has neither a FAILSAFE MANIFEST.json nor a database export inside.' };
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

export function pgEnv(dbUrl: string): NodeJS.ProcessEnv {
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
    const info = source.inspection as { appSchemas?: string[]; extensions?: string[]; authTables?: string[]; scheduledJobs?: boolean; hasAuthUsers?: boolean } | null;
    return {
      summary: [
        `Restore ${source.filename} into Supabase project ${ref}.`,
        info?.extensions?.length ? `Switch on the extensions the app used: ${info.extensions.join(', ')}.` : 'No extensions to switch on.',
        info?.authTables?.length ? `Logins: ${info.authTables.join(', ')} (password hashes and passkeys included, so nobody has to reset a password).` : 'The backup has no logins to restore.',
        `App data: every table, row, function, view and policy in ${info?.appSchemas?.join(', ') || 'public'}; then the sign-up trigger, storage rules and realtime settings${info?.scheduledJobs ? ', then scheduled jobs' : ''}.`,
        `Anything pointing at the old project (its address and keys inside jobs, webhooks, Vault and stored links) is re-pointed to ${ref}.`,
        'Each step is one transaction that rolls back on the first error. Restore into an empty project. Row counts are checked at the end.',
      ],
      phrase: `restore into ${ref}`,
    };
  }
  if (step === 'restore_failsafe2') {
    if (source.kind !== 'failsafe2') throw new HttpError(409, 'That is not a FAILSAFE v2 backup.', 'wrong_kind');
    const info = source.inspection as { ok?: boolean; tables?: unknown[]; totalRows?: number; authTables?: string[]; appSchemas?: string[]; problems?: string[] } | null;
    if (!info?.ok) throw new HttpError(409, `The backup did not verify: ${(info?.problems ?? []).join('; ')}`, 'unverified');
    return {
      summary: [
        `Restore FAILSAFE backup ${source.label ?? ''} into Supabase project ${ref}: ${info.totalRows} rows across ${info.tables?.length} tables.`,
        info.authTables?.length ? `Logins: ${info.authTables.join(', ')} (password hashes and passkeys included).` : 'No logins in this backup.',
        `Schema of ${info.appSchemas?.join(', ') || 'public'} (tables, functions, views, keys, indexes, triggers incl. the sign-up trigger, security policies, realtime, grants), then scheduled jobs and Vault.`,
        `Old addresses and keys are re-pointed to ${ref}. One transaction for schema and data; it rolls back on the first error. Restore into an empty project.`,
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
    const result = await run('psql', args, { env: pgEnv(dbUrl), timeoutMs: 60 * 60_000, onLine: (line) => line.trim() && log(line) });
    if (result.code !== 0) throw new Error(`psql failed: ${lastLines(result.stderr, 6)}`);
    log('Migrations applied. If you later use the Supabase CLI, mark them applied with `supabase migration repair --status applied`.');
    return { applied: files.length };
  }
  const source = getSource(projectId, sourceId ?? '');
  const file = sourceFile(projectId, source);
  if (step === 'restore_pgdump') {
    const dbUrl = getSecret(`db.${projectId}.dbUrl`);
    if (!dbUrl) throw new HttpError(412, 'Add the target database connection string first.', 'no_db_url');
    const targetUrl = readMeta(projectId).database?.targetUrl;
    if (!targetUrl) throw new HttpError(412, 'Set the target Supabase project first.', 'no_target');
    const { rewrites, notes } = await buildRewrites(projectId, targetUrl, ref);
    for (const note of notes) log(`Note: ${note}`);
    const report = await restoreFull({ file, env: pgEnv(dbUrl), rewrites, vault: vaultSecrets(projectId), timeoutMs: config.restoreMaxMinutes * 60_000, log });
    const meta = readMeta(projectId);
    writeMeta({ ...meta, database: { ...(meta.database ?? { targetUrl, configuredAt: null }), lastRestore: { at: new Date().toISOString(), sourceId: source.id, report } } as never });
    return { restored: true, ...report };
  }
  if (step === 'restore_failsafe2') {
    const dbUrl = getSecret(`db.${projectId}.dbUrl`);
    if (!dbUrl) throw new HttpError(412, 'Add the target database connection string first.', 'no_db_url');
    const targetUrl = readMeta(projectId).database?.targetUrl;
    if (!targetUrl) throw new HttpError(412, 'Set the target Supabase project first.', 'no_target');
    const { rewrites, notes } = await buildRewrites(projectId, targetUrl, ref);
    for (const note of notes) log(`Note: ${note}`);
    const report = await restoreKit({ sourceDir: path.dirname(file), env: pgEnv(dbUrl), rewrites, vault: vaultSecrets(projectId), timeoutMs: config.restoreMaxMinutes * 60_000, log });
    return { restored: true, ...report };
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
    const real = await run(process.execPath, [script], { cwd: path.dirname(script), env, timeoutMs: config.restoreMaxMinutes * 60_000, onLine: (line) => line.trim() && log(line) });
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

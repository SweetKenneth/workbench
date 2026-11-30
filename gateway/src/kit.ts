/**
 * FAILSAFE v2 kit backups: made inside a Lovable Cloud app by the failsafe-kit edge function and
 * admin page, brought here either as a 7-day import link (pasted into "Download link") or as the
 * zip the admin page downloads.
 *
 * Layout on disk, per source: <source>/backup/
 *   MANIFEST.json, schema-pre.sql, schema-post.sql, cron.sql, secrets.enc.json (optional)
 *   data/<schema>.<table>.<n>.copy.gz       COPY text, gzip, SHA-256 in the manifest
 *   storage/<bucket>/<path>                 every storage file
 *
 * Restore: extensions first (each on its own), then one transaction with the schema (part 1), every
 * table's rows (logins staged across auth versions), and the schema's part 2 (keys, indexes,
 * triggers, policies, realtime, grants, sequences); scheduled jobs and Vault separately; row counts
 * checked against the manifest. Old addresses and keys are re-pointed as in the full restore.
 * "Use this backup" hands storage files and (with the passphrase) secrets and Vault to the FAILSAFE
 * copy steps.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { HttpError, lastLines } from './util.js';
import { setSecret } from './secrets.js';
import { adoptCapture, backupRoot } from './capture.js';
import { assertPublicUrl } from './database.js';
import { describeAuthColumns, psqlTransaction, quoteIdent, quoteLiteral, sql, stagedInsert, type Rewrite } from './restore.js';

const GB = 1024 ** 3;

export interface KitTable { schema: string; table: string; columns: string[]; rows: number; parts: { path: string; rows: number; bytes: number; sha256: string }[] }
export interface KitManifest {
  kind: 'shpbl.failsafe.backup';
  version: 2;
  id: string;
  createdAt: string;
  finishedAt: string;
  source: { url: string; ref: string; postgres: string };
  schemas: string[];
  notes: string[];
  files: string[];
  secretNames: string[];
  vaultNames: string[];
  secretsIncluded: boolean;
  tables: KitTable[];
  storage: { buckets: { id: string; name: string; public: boolean; file_size_limit: number | null; allowed_mime_types: string[] | null }[]; objects: { bucket: string; path: string; size: number; mimetype: string | null; cacheControl: string | null }[] };
}

export const kitDir = (sourceDir: string) => path.join(sourceDir, 'backup');
export const readKitManifest = (sourceDir: string) => JSON.parse(fs.readFileSync(path.join(kitDir(sourceDir), 'MANIFEST.json'), 'utf8')) as KitManifest;

export function isKitManifest(value: unknown): value is KitManifest {
  return Boolean(value && typeof value === 'object' && (value as KitManifest).kind === 'shpbl.failsafe.backup' && (value as KitManifest).version === 2);
}

/** Paths inside a backup must stay inside it. */
function inside(root: string, rel: string) {
  const full = path.resolve(root, rel);
  if (!full.startsWith(`${path.resolve(root)}${path.sep}`)) throw new HttpError(400, `Unsafe path in backup: ${rel}`, 'invalid');
  return full;
}

async function fetchTo(file: string, url: string, expected: number | null) {
  await assertPublicUrl(url);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60 * 60_000) });
      if (!res.ok || !res.body) throw new Error(`answered ${res.status}${res.status === 400 || res.status === 403 ? ' (the link may have expired: make a new one in the app)' : ''}`);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const partial = `${file}.part`;
      await new Promise<void>((resolve, reject) => {
        Readable.fromWeb(res.body as never).on('error', reject).pipe(fs.createWriteStream(partial, { mode: 0o600 })).on('error', reject).on('finish', () => resolve());
      });
      if (expected !== null && fs.statSync(partial).size !== expected) throw new Error(`got ${fs.statSync(partial).size} of ${expected} bytes`);
      fs.renameSync(partial, file);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

const sha256File = async (file: string) => {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
};

/** Downloads everything an import link lists into <sourceDir>/backup. */
export async function materializeImport(sourceDir: string, link: { manifest: KitManifest; files: Record<string, string>; storage: { bucket: string; path: string; url: string }[] }, log: (line: string) => void) {
  if (!isKitManifest(link.manifest)) throw new HttpError(400, 'That link is not a FAILSAFE v2 backup.', 'invalid');
  const root = kitDir(sourceDir);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const sizes = new Map<string, number>();
  for (const t of link.manifest.tables) for (const p of t.parts) sizes.set(p.path, p.bytes);
  const objectSize = new Map(link.manifest.storage.objects.map((o) => [`${o.bucket}/${o.path}`, o.size]));
  const total = [...sizes.values()].reduce((n, b) => n + b, 0) + [...objectSize.values()].reduce((n, b) => n + b, 0);
  const stats = fs.statfsSync(root);
  if (stats.bavail * stats.bsize < total + 2 * GB) throw new HttpError(507, `Not enough disk space: the backup needs ${(total / GB).toFixed(1)} GB plus 2 GB spare.`, 'no_space');
  log(`Backup ${link.manifest.id}: ${Object.keys(link.files).length} file(s) and ${link.storage.length} storage file(s), ${(total / GB).toFixed(2)} GB.`);
  let done = 0;
  for (const [rel, url] of Object.entries(link.files)) {
    await fetchTo(inside(root, rel), url, sizes.get(rel) ?? null);
    if (++done % 25 === 0) log(`${done} of ${Object.keys(link.files).length} backup files`);
  }
  done = 0;
  for (const item of link.storage) {
    await fetchTo(inside(root, path.join('storage', item.bucket, item.path)), item.url, objectSize.get(`${item.bucket}/${item.path}`) ?? null);
    if (++done % 25 === 0 || done === link.storage.length) log(`${done} of ${link.storage.length} storage files`);
  }
}

export async function inspectKit(sourceDir: string) {
  const manifest = readKitManifest(sourceDir);
  const root = kitDir(sourceDir);
  const problems: string[] = [];
  for (const file of manifest.files) if (!fs.existsSync(inside(root, file))) problems.push(`missing ${file}`);
  for (const t of manifest.tables) for (const p of t.parts) {
    const file = inside(root, p.path);
    if (!fs.existsSync(file)) problems.push(`missing ${p.path}`);
    else if ((await sha256File(file)) !== p.sha256) problems.push(`${p.path} does not match its SHA-256`);
  }
  const files = manifest.storage.objects.filter((o) => fs.existsSync(inside(root, path.join('storage', o.bucket, o.path)))).length;
  if (files < manifest.storage.objects.length) problems.push(`${manifest.storage.objects.length - files} storage file(s) missing`);
  return {
    ok: problems.length === 0,
    problems: problems.slice(0, 20),
    backupId: manifest.id,
    source: manifest.source,
    finishedAt: manifest.finishedAt,
    appSchemas: manifest.schemas,
    tables: manifest.tables.map((t) => ({ table: `${t.schema}.${t.table}`, rows: t.rows })),
    totalRows: manifest.tables.reduce((n, t) => n + t.rows, 0),
    authTables: manifest.tables.filter((t) => t.schema === 'auth').map((t) => t.table),
    buckets: manifest.storage.buckets.length,
    storageFiles: files,
    storageBytes: manifest.storage.objects.reduce((n, o) => n + o.size, 0),
    secretNames: manifest.secretNames,
    vaultNames: manifest.vaultNames,
    secretsIncluded: manifest.secretsIncluded,
    notes: manifest.notes,
  };
}

export function decryptKitSecrets(sourceDir: string, passphrase: string) {
  const file = path.join(kitDir(sourceDir), 'secrets.enc.json');
  if (!fs.existsSync(file)) throw new HttpError(409, 'This backup was made without a passphrase, so it has no secrets.', 'no_secrets');
  const sealed = JSON.parse(fs.readFileSync(file, 'utf8')) as { iterations: number; salt: string; iv: string; data: string };
  const key = crypto.pbkdf2Sync(passphrase, Buffer.from(sealed.salt, 'base64'), sealed.iterations, 32, 'sha256');
  const data = Buffer.from(sealed.data, 'base64');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as { secrets: Record<string, string>; vault: { name: string; description: string | null; secret: string }[]; platform: { url: string; anonKey: string | null; serviceKey: string | null } };
  } catch {
    throw new HttpError(403, 'Wrong passphrase.', 'wrong_passphrase');
  }
}

/** Hands this backup's storage files, secrets and Vault to the FAILSAFE copy steps. */
export function useKitBackup(projectId: string, sourceDir: string, passphrase: string | null) {
  const manifest = readKitManifest(sourceDir);
  const unlocked = passphrase ? decryptKitSecrets(sourceDir, passphrase) : null;
  if (unlocked) {
    setSecret(`capture.${projectId}.secrets`, JSON.stringify(unlocked.secrets));
    setSecret(`capture.${projectId}.vault`, JSON.stringify(unlocked.vault));
    setSecret(`capture.${projectId}.oldKeys`, JSON.stringify({ anonKey: unlocked.platform.anonKey, serviceKey: unlocked.platform.serviceKey }));
  }
  const target = backupRoot(projectId);
  for (const o of manifest.storage.objects) {
    const from = inside(kitDir(sourceDir), path.join('storage', o.bucket, o.path));
    const to = inside(target, path.join(o.bucket, o.path));
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); }
  }
  const secretNames = unlocked ? Object.keys(unlocked.secrets).sort() : [];
  adoptCapture(projectId, {
    sourceRef: manifest.source.ref,
    read: {
      at: manifest.finishedAt,
      secretNames,
      skippedNames: [],
      lovableOnly: secretNames.filter((name) => /^LOVABLE_/.test(name)),
      database: null,
      databaseError: 'From a FAILSAFE kit backup: restore it from the backup list.',
      vault: unlocked ? { count: unlocked.vault.length, names: unlocked.vault.map((v) => v.name) } : null,
      cron: [],
      extensions: [],
      buckets: manifest.storage.buckets,
      objects: manifest.storage.objects.length,
      bytes: manifest.storage.objects.reduce((n, o) => n + o.size, 0),
      apiPaths: 0,
      mapCommit: null,
    },
    objects: manifest.storage.objects,
  });
  return { secrets: secretNames.length, vault: unlocked?.vault.length ?? 0, files: manifest.storage.objects.length, unlocked: Boolean(unlocked) };
}

/* ------------------------------------------------------------------ restore */

export async function restoreKit(input: { sourceDir: string; env: NodeJS.ProcessEnv; rewrites: Rewrite[]; vault: { name: string; description: string | null; secret: string }[]; timeoutMs: number; log: (line: string) => void }) {
  const { env, rewrites, log } = input;
  const root = kitDir(input.sourceDir);
  const manifest = readKitManifest(input.sourceDir);
  const warnings: string[] = [...manifest.notes];
  const rewriteCounts = new Map<string, number>();
  const rewrite = (line: string) => {
    for (const r of rewrites) {
      if (r.from && line.includes(r.from)) {
        const parts = line.split(r.from);
        rewriteCounts.set(r.label, (rewriteCounts.get(r.label) ?? 0) + parts.length - 1);
        line = parts.join(r.to);
      }
    }
    return line;
  };
  const pre = fs.readFileSync(path.join(root, 'schema-pre.sql'), 'utf8').split('\n');
  const extensions = pre.filter((line) => /^CREATE EXTENSION IF NOT EXISTS/.test(line));
  const done: string[] = [];
  for (const statement of extensions) {
    const name = /EXISTS "([^"]+)"/.exec(statement)?.[1] ?? statement;
    const result = await sql(env, statement);
    if (result.code === 0) done.push(name);
    else warnings.push(`Extension ${name} could not be switched on (${lastLines(result.stderr, 1)}). Turn it on in Database → Extensions if the app needs it.`);
  }
  if (extensions.length) log(`Extensions on: ${done.join(', ') || 'none'}.`);

  const stage = await describeAuthColumns(env);
  const auth = manifest.tables.filter((t) => t.schema === 'auth');
  const missingAuth = auth.filter((t) => !stage.has(`auth.${t.table}`));
  if (missingAuth.length) warnings.push(`The new project has no auth table for: ${missingAuth.map((t) => t.table).join(', ')}; those rows were left out.`);
  const app = manifest.tables.filter((t) => t.schema !== 'auth');

  log(`Restoring ${manifest.tables.length} tables (${manifest.tables.reduce((n, t) => n + t.rows, 0)} rows) in one transaction…`);
  await psqlTransaction(env, input.timeoutMs, log, async (emit) => {
    for (const line of pre) if (!/^CREATE EXTENSION IF NOT EXISTS/.test(line)) await emit(rewrite(line));
    const copyTable = async (t: KitTable, staged: boolean) => {
      const cols = t.columns.map(quoteIdent).join(', ');
      const target = `${quoteIdent(t.schema)}.${quoteIdent(t.table)}`;
      const stageName = `pg_temp.${quoteIdent(`stage_${t.schema}_${t.table}`)}`;
      if (staged) await emit(`CREATE TEMP TABLE ${stageName.slice(8)} (${t.columns.map((c) => `${quoteIdent(c)} text`).join(', ')});`);
      for (const part of t.parts) {
        await emit(`COPY ${staged ? stageName : target} (${cols}) FROM stdin;`);
        const lines = readline.createInterface({ input: fs.createReadStream(inside(root, part.path)).pipe(zlib.createGunzip()), crlfDelay: Infinity });
        for await (const line of lines) await emit(rewrite(line));
        await emit('\\.');
      }
      if (staged) await emit(stagedInsert(`auth.${t.table}`, stageName, t.columns, stage.get(`auth.${t.table}`)!));
    };
    for (const t of auth.filter((x) => stage.has(`auth.${x.table}`))) await copyTable(t, true);
    for (const t of app) await copyTable(t, false);
    for (const line of fs.readFileSync(path.join(root, 'schema-post.sql'), 'utf8').split('\n')) await emit(rewrite(line));
  });
  log('Schema, logins and rows restored.');

  const cron = fs.existsSync(path.join(root, 'cron.sql')) ? fs.readFileSync(path.join(root, 'cron.sql'), 'utf8').split('\n').filter((line) => line.startsWith('SELECT cron.schedule')) : [];
  if (cron.length) {
    const on = await sql(env, "select count(*) from pg_extension where extname = 'pg_cron'");
    if (on.stdout.trim() !== '1') warnings.push(`The app has ${cron.length} scheduled job(s) but pg_cron is not on in the new project. Turn it on, then run cron.sql from the backup.`);
    else {
      let made = 0;
      for (const statement of cron) { const r = await sql(env, rewrite(statement)); if (r.code === 0) made += 1; else warnings.push(`Scheduled job not created: ${lastLines(r.stderr, 1)}`); }
      log(`${made} scheduled job(s) created.`);
    }
  }

  if (input.vault.length) {
    let made = 0;
    for (const entry of input.vault) {
      const statement = `select vault.create_secret(${quoteLiteral(rewrite(entry.secret))}, ${quoteLiteral(entry.name)}, ${entry.description ? quoteLiteral(entry.description) : 'null'}) where not exists (select 1 from vault.secrets where name = ${quoteLiteral(entry.name)})`;
      const r = await sql(env, statement);
      if (r.code === 0) made += 1; else warnings.push(`Vault secret ${entry.name} could not be created: ${lastLines(r.stderr, 1)}`);
    }
    log(`Vault: ${made} of ${input.vault.length} recreated.`);
  } else if (manifest.vaultNames.length) {
    warnings.push(`The backup has ${manifest.vaultNames.length} Vault secret(s). Press "Use this backup" with the passphrase, then restore again or create them from the FAILSAFE section.`);
  }

  const tables = [];
  for (const t of manifest.tables.filter((x) => !missingAuth.includes(x))) {
    const r = await sql(env, `select count(*) from ${quoteIdent(t.schema)}.${quoteIdent(t.table)}`);
    const actual = r.code === 0 ? Number(r.stdout.trim()) : null;
    tables.push({ table: `${t.schema}.${t.table}`, expected: t.rows, actual, ok: actual !== null && actual >= t.rows });
  }
  const bad = tables.filter((t) => !t.ok);
  log(bad.length ? `Row counts differ for: ${bad.map((t) => t.table).join(', ')}` : `Row counts match for all ${tables.length} table(s).`);
  if (rewriteCounts.size) log(`Re-pointed to the new project: ${[...rewriteCounts].map(([label, n]) => `${label} ×${n}`).join(', ')}.`);
  for (const w of warnings) log(`Note: ${w}`);
  return { tables, warnings, rewrites: Object.fromEntries(rewriteCounts), extensions: done };
}


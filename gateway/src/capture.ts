/**
 * FAILSAFE capture: takes everything out of a Lovable Cloud app from the inside, through a
 * temporary edge function (capture-function.ts) the owner adds to the app.
 *
 * One "read" job collects, in this order:
 *   secrets     every app secret (values sealed in transit, stored encrypted here)
 *   database    a complete pg_dump of the live database, made by this server with the app's own
 *               database address; becomes a normal restorable backup in the Database panel
 *   vault       Vault secrets read unlocked (they cannot be decrypted in another project)
 *   cron        scheduled jobs, for the report
 *   openapi     the app's REST API description
 *   storage     every bucket and every object's path, size and type
 * then writes the backend map (failsafe/ in the repository) so agents can read the whole backend.
 *
 * Copies into the new project are separate approved jobs: secrets through the Supabase
 * Management API, storage through the new project's Storage API (with a backup copy kept here).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { readMeta } from './projects.js';
import { deleteSecret, getSecret, secretInfo, setSecret } from './secrets.js';
import { HttpError, lastLines, readJsonFile, run, writeJsonFile } from './util.js';
import { adoptSourceFile, assertPublicUrl, pgEnv, targetRef } from './database.js';
import { CAPTURE_FUNCTION_NAME, captureFunctionSource, capturePrompt, REMOVE_PROMPT } from './capture-function.js';
import { writeBackendMap } from './backend-map.js';

const GB = 1024 ** 3;
const SESSION_HOURS = 48;
const captureDir = (projectId: string) => path.join(config.dataDir, 'capture', projectId);
const stateFile = (projectId: string) => path.join(captureDir(projectId), 'state.json');
const inventoryFile = (projectId: string) => path.join(captureDir(projectId), 'inventory.json');
export const backupRoot = (projectId: string) => path.join(captureDir(projectId), 'storage');

export interface BucketInfo { id: string; name: string; public: boolean; file_size_limit: number | null; allowed_mime_types: string[] | null }
export interface StoredObject { bucket: string; path: string; size: number; mimetype: string | null; cacheControl: string | null }

export interface CaptureState {
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  functionUrl: string | null;
  sourceRef: string | null;
  code: string;
  read?: {
    at: string;
    secretNames: string[];
    skippedNames: string[];
    lovableOnly: string[];
    database: { sourceId: string; bytes: number; excluded: string[] } | null;
    databaseError: string | null;
    vault: { count: number; names: string[] } | null;
    cron: { jobname: string; schedule: string }[];
    extensions: string[];
    buckets: BucketInfo[];
    objects: number;
    bytes: number;
    apiPaths: number;
    mapCommit: string | null;
  };
  copies?: {
    secrets?: { at: string; ref: string; names: string[] };
    storage?: { at: string; ref: string; buckets: number; objects: number; bytes: number; failed: number };
  };
}

export const readState = (projectId: string) => readJsonFile<CaptureState | null>(stateFile(projectId), null);
const saveState = (projectId: string, state: CaptureState) => writeJsonFile(stateFile(projectId), state);
const secretKey = (projectId: string, name: string) => `capture.${projectId}.${name}`;

/* ------------------------------------------------------------------ session */

export function startCapture(projectId: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const token = crypto.randomBytes(32).toString('base64url');
  const sessionId = `fs_${crypto.randomBytes(6).toString('hex')}`;
  const expiresAt = Date.now() + SESSION_HOURS * 3600_000;
  const code = captureFunctionSource({ sessionId, tokenSha256: crypto.createHash('sha256').update(token).digest('hex'), publicKeySpkiB64: publicKey.toString('base64'), expiresAt });
  setSecret(secretKey(projectId, 'privateKey'), privateKey);
  setSecret(secretKey(projectId, 'token'), token);
  const sourceRef = readMeta(projectId).profile?.supabase?.projectRef ?? null;
  const previous = readState(projectId);
  const state: CaptureState = {
    sessionId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    functionUrl: sourceRef ? `https://${sourceRef}.supabase.co/functions/v1/${CAPTURE_FUNCTION_NAME}` : null,
    sourceRef,
    code,
    read: previous?.read,
    copies: previous?.copies,
  };
  saveState(projectId, state);
  return captureInfo(projectId);
}

export function setFunctionUrl(projectId: string, raw: string) {
  const state = requireState(projectId);
  const url = new URL(raw.trim());
  const local = process.env.WORKBENCH_TEST_ALLOW_LOCAL_LINKS === '1' && url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) throw new HttpError(400, 'The function link must start with https://', 'invalid');
  saveState(projectId, { ...state, functionUrl: url.toString(), sourceRef: url.hostname.endsWith('.supabase.co') ? url.hostname.split('.')[0] : state.sourceRef });
  return captureInfo(projectId);
}

export function captureInfo(projectId: string) {
  const state = readState(projectId);
  const active = Boolean(state && getSecret(secretKey(projectId, 'token')) && Date.parse(state.expiresAt) > Date.now());
  return {
    session: state ? { active, sessionId: state.sessionId, expiresAt: state.expiresAt, functionUrl: state.functionUrl, sourceRef: state.sourceRef } : null,
    prompt: state && active ? capturePrompt(state.code) : null,
    removePrompt: REMOVE_PROMPT,
    read: state?.read ?? null,
    copies: state?.copies ?? {},
    accessToken: secretInfo('supabase.accessToken'),
    storageBackup: state?.read ? { path: path.relative(config.dataDir, backupRoot(projectId)) } : null,
  };
}

function requireState(projectId: string): CaptureState {
  const state = readState(projectId);
  if (!state) throw new HttpError(409, 'Start a capture first.', 'no_capture');
  return state;
}

/** Ends the session: forgets the key, the password and every captured secret value. */
export function endCapture(projectId: string) {
  for (const name of ['privateKey', 'token', 'secrets', 'vault', 'dbUrl', 'oldKeys']) deleteSecret(secretKey(projectId, name));
  const state = readState(projectId);
  if (state) saveState(projectId, { ...state, expiresAt: new Date(0).toISOString() });
  return captureInfo(projectId);
}

/* ------------------------------------------------------------------ calling the function */

function unseal(projectId: string, sealed: { key: string; iv: string; data: string }, sessionId: string): unknown {
  const privateKey = getSecret(secretKey(projectId, 'privateKey'));
  if (!privateKey) throw new HttpError(409, 'This capture session has ended. Start a new one.', 'no_capture');
  const raw = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.key, 'base64'));
  const data = Buffer.from(sealed.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', raw, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(plain) as { session: string; value: unknown };
  if (parsed.session !== sessionId) throw new HttpError(409, 'The app is running an older capture function. Paste the newest instruction into Lovable.', 'stale_function');
  return parsed.value;
}

export async function callFunction<T>(projectId: string, op: string, body: Record<string, unknown> = {}): Promise<T> {
  const state = requireState(projectId);
  const token = getSecret(secretKey(projectId, 'token'));
  if (!token || Date.parse(state.expiresAt) < Date.now()) throw new HttpError(409, 'This capture session has ended. Start a new one.', 'no_capture');
  if (!state.functionUrl) throw new HttpError(412, 'Add the capture function link first.', 'no_function_url');
  const url = await assertPublicUrl(state.functionUrl);
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-failsafe-token': token }, body: JSON.stringify({ op, ...body }), signal: AbortSignal.timeout(150_000) });
  } catch (error) {
    throw new HttpError(502, `Could not reach the capture function (${(error as { cause?: { code?: string } }).cause?.code ?? (error as Error).message}).`, 'function_unreachable');
  }
  const text = await res.text();
  if (res.status === 401) throw new HttpError(502, `The function asks for sign-in. Ask Lovable to set verify_jwt = false for ${CAPTURE_FUNCTION_NAME} in supabase/config.toml.`, 'function_jwt');
  if (res.status === 404) throw new HttpError(502, 'The capture function did not answer. Check that Lovable deployed it and that you pasted the newest instruction (starting again changes its password).', 'function_missing');
  let json: Record<string, unknown>;
  try { json = JSON.parse(text); } catch { throw new HttpError(502, `The capture function answered ${res.status} with something unexpected.`, 'function_error'); }
  if (!res.ok || typeof json.error === 'string') throw new HttpError(502, `The capture function reported: ${String(json.error ?? res.status)}`, 'function_error');
  return unseal(projectId, json as { key: string; iv: string; data: string }, state.sessionId) as T;
}

/* ------------------------------------------------------------------ reading everything */

const LOVABLE_ONLY = /^LOVABLE_/;

/** Session-mode address for pg_dump: the transaction pooler (6543) cannot carry a dump. */
export function dumpAddress(raw: string): string {
  const url = new URL(raw);
  if (url.hostname.endsWith('pooler.supabase.com') && url.port === '6543') url.port = '5432';
  if (!url.searchParams.has('sslmode') && !['127.0.0.1', 'localhost'].includes(url.hostname)) url.searchParams.set('sslmode', 'require');
  return url.toString();
}

async function fullDump(projectId: string, dbUrl: string, log: (line: string) => void) {
  const dir = path.join(config.dataDir, 'db-sources', projectId, 'incoming');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const file = path.join(dir, `failsafe-full-${stamp}.backup`);
  const excluded: string[] = [];
  const env = pgEnv(dumpAddress(dbUrl));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const args = ['-Fc', '--no-owner', '--no-privileges', '-f', file, ...excluded.flatMap((item) => item.startsWith('schema:') ? ['--exclude-schema', item.slice(7)] : ['--exclude-table-data', item.slice(6)])];
    log(attempt === 0 ? 'Copying the complete live database (every schema)…' : `Trying again without ${excluded[excluded.length - 1]}…`);
    const result = await run('pg_dump', args, { env, timeoutMs: config.restoreMaxMinutes * 60_000 });
    if (result.code === 0) {
      const adopted = await adoptSourceFile(projectId, file, path.basename(file));
      return { sourceId: adopted.id, bytes: adopted.bytes, excluded };
    }
    const denied = /permission denied for (schema|table|sequence|view|materialized view) "?([\w.]+)"?/i.exec(result.stderr);
    if (!denied) throw new Error(`pg_dump failed: ${lastLines(result.stderr, 6)}`);
    excluded.push(denied[1].toLowerCase() === 'schema' ? `schema:${denied[2]}` : `table:${denied[2]}`);
    log(`The app's database refuses to share ${denied[2]} (a Supabase internal); leaving it out.`);
  }
  throw new Error('pg_dump kept hitting areas it may not read.');
}

async function psqlJson<T>(dbUrl: string, sql: string): Promise<T | null> {
  const result = await run('psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env: pgEnv(dumpAddress(dbUrl)), timeoutMs: 120_000 });
  if (result.code !== 0) return null;
  return JSON.parse(result.stdout.trim() || 'null') as T;
}

async function listAll(listPage: (bucket: string, prefix: string, offset: number) => Promise<Record<string, unknown>[]>, bucket: string) {
  const objects: StoredObject[] = [];
  const queue = [''];
  while (queue.length) {
    const prefix = queue.shift()!;
    for (let offset = 0; ; offset += 1000) {
      const page = await listPage(bucket, prefix, offset);
      for (const entry of page) {
        const name = String(entry.name);
        const meta = (entry.metadata ?? null) as Record<string, unknown> | null;
        if (entry.id === null || entry.id === undefined) queue.push(`${prefix}${name}/`);
        else objects.push({ bucket, path: `${prefix}${name}`, size: Number(meta?.size ?? 0), mimetype: (meta?.mimetype as string) ?? null, cacheControl: (meta?.cacheControl as string) ?? null });
      }
      if (page.length < 1000) break;
    }
  }
  return objects;
}

export async function readEverything(projectId: string, log: (line: string) => void) {
  const state = requireState(projectId);

  log('Secrets…');
  const { secrets, skipped } = await callFunction<{ secrets: Record<string, string>; skipped: string[] }>(projectId, 'secrets');
  setSecret(secretKey(projectId, 'secrets'), JSON.stringify(secrets));
  const secretNames = Object.keys(secrets).sort();
  const lovableOnly = secretNames.filter((name) => LOVABLE_ONLY.test(name));
  log(`${secretNames.length} secrets captured (values stored encrypted). Left out as Supabase built-ins: ${skipped.filter((name) => name.startsWith('SUPABASE_')).length}.`);

  let database: NonNullable<CaptureState['read']>['database'] = null;
  let databaseError: string | null = null;
  let vault: NonNullable<CaptureState['read']>['vault'] = null;
  let cron: { jobname: string; schedule: string }[] = [];
  let extensions: string[] = [];
  try {
    const { url, anonKey, serviceKey } = await callFunction<{ url: string; anonKey: string | null; serviceKey: string | null }>(projectId, 'database');
    setSecret(secretKey(projectId, 'dbUrl'), url);
    setSecret(secretKey(projectId, 'oldKeys'), JSON.stringify({ anonKey, serviceKey }));
    database = await fullDump(projectId, url, log);
    log(`Database copied: ${(database.bytes / GB).toFixed(2)} GB. It is now a backup you can restore below.`);
    const vaultRows = await psqlJson<{ name: string; description: string | null; secret: string }[]>(url,
      "select coalesce(json_agg(json_build_object('name', name, 'description', description, 'secret', decrypted_secret) order by name), '[]') from vault.decrypted_secrets");
    if (vaultRows) {
      setSecret(secretKey(projectId, 'vault'), JSON.stringify(vaultRows));
      vault = { count: vaultRows.length, names: vaultRows.map((row) => row.name) };
      log(`Vault: ${vaultRows.length} secret(s) read unlocked and stored encrypted.`);
    }
    cron = (await psqlJson<{ jobname: string; schedule: string }[]>(url, "select coalesce(json_agg(json_build_object('jobname', jobname, 'schedule', schedule) order by jobid), '[]') from cron.job")) ?? [];
    extensions = (await psqlJson<string[]>(url, "select coalesce(json_agg(extname order by extname), '[]') from pg_extension where extname <> 'plpgsql'")) ?? [];
  } catch (error) {
    databaseError = error instanceof Error ? error.message : String(error);
    log(`Database copy did not work: ${databaseError}. Lovable's own export still works for the database; everything else continues.`);
  }

  log('API description…');
  const { openapi } = await callFunction<{ openapi: Record<string, unknown> }>(projectId, 'openapi');
  fs.mkdirSync(captureDir(projectId), { recursive: true, mode: 0o700 });
  writeJsonFile(path.join(captureDir(projectId), 'openapi.json'), openapi);

  log('Storage…');
  const { buckets } = await callFunction<{ buckets: BucketInfo[] }>(projectId, 'buckets');
  const objects: StoredObject[] = [];
  for (const bucket of buckets) {
    const found = await listAll(async (name, prefix, offset) => (await callFunction<{ entries: Record<string, unknown>[] }>(projectId, 'list', { bucket: name, prefix, offset })).entries ?? [], bucket.id);
    objects.push(...found);
    log(`Bucket ${bucket.id}${bucket.public ? ' (public)' : ''}: ${found.length} file(s), ${(found.reduce((sum, item) => sum + item.size, 0) / 1048576).toFixed(1)} MB`);
  }
  writeJsonFile(inventoryFile(projectId), objects);

  const read: NonNullable<CaptureState['read']> = {
    at: new Date().toISOString(),
    secretNames,
    skippedNames: skipped,
    lovableOnly,
    database,
    databaseError,
    vault,
    cron,
    extensions,
    buckets,
    objects: objects.length,
    bytes: objects.reduce((sum, item) => sum + item.size, 0),
    apiPaths: Object.keys((openapi.paths ?? {}) as object).length,
    mapCommit: null,
  };
  saveState(projectId, { ...requireState(projectId), read });

  log('Writing the backend map into the project (failsafe/)…');
  read.mapCommit = await writeBackendMap(projectId, { state: { ...state, read }, openapi, objects, log });
  saveState(projectId, { ...requireState(projectId), read });
  log('Done. Everything is captured.');
  return read;
}

/* ------------------------------------------------------------------ copying secrets */

const managementApi = () => (process.env.WORKBENCH_SUPABASE_API_URL || 'https://api.supabase.com').replace(/\/+$/, '');

export function capturedSecrets(projectId: string): Record<string, string> {
  const raw = getSecret(secretKey(projectId, 'secrets'));
  if (!raw) throw new HttpError(409, 'No captured secrets. Read from Lovable first.', 'no_secrets');
  return JSON.parse(raw) as Record<string, string>;
}

export function planSecretsCopy(projectId: string, names: string[]) {
  const ref = targetRef(projectId);
  const secrets = capturedSecrets(projectId);
  const unknown = names.filter((name) => !(name in secrets));
  if (unknown.length) throw new HttpError(400, `Not captured: ${unknown.join(', ')}`, 'invalid');
  if (!names.length) throw new HttpError(400, 'Pick at least one secret.', 'invalid');
  if (!getSecret('supabase.accessToken')) throw new HttpError(412, 'Add your Supabase access token first (supabase.com/dashboard/account/tokens).', 'no_access_token');
  return {
    summary: [
      `Write ${names.length} secret(s) into Supabase project ${ref}, for its edge functions. A secret with the same name there is replaced.`,
      `Names: ${names.join(', ')}.`,
    ],
    phrase: `copy secrets into ${ref}`,
  };
}

export async function copySecrets(projectId: string, names: string[], log: (line: string) => void) {
  const ref = targetRef(projectId);
  const secrets = capturedSecrets(projectId);
  const token = getSecret('supabase.accessToken');
  if (!token) throw new HttpError(412, 'Add your Supabase access token first.', 'no_access_token');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  log(`Writing ${names.length} secret(s) into ${ref}…`);
  const res = await fetch(`${managementApi()}/v1/projects/${ref}/secrets`, { method: 'POST', headers, body: JSON.stringify(names.map((name) => ({ name, value: secrets[name] }))) });
  if (!res.ok) {
    const hint = res.status === 401 ? ' The access token was refused; make a new one.' : res.status === 404 ? ' The access token cannot see that project.' : '';
    throw new Error(`Supabase answered ${res.status}: ${(await res.text()).slice(0, 300)}.${hint}`);
  }
  const listed = await fetch(`${managementApi()}/v1/projects/${ref}/secrets`, { headers });
  const present = new Set(((await listed.json()) as { name: string }[]).map((item) => item.name));
  const missing = names.filter((name) => !present.has(name));
  if (missing.length) throw new Error(`Written, but Supabase does not list: ${missing.join(', ')}`);
  log(`All ${names.length} secret(s) are in ${ref}.`);
  const state = requireState(projectId);
  saveState(projectId, { ...state, copies: { ...state.copies, secrets: { at: new Date().toISOString(), ref, names } } });
  return { copied: names.length };
}

/* ------------------------------------------------------------------ copying storage */

const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');

function targetStorage(projectId: string) {
  const url = readMeta(projectId).database?.targetUrl;
  const key = getSecret(`db.${projectId}.serviceKey`);
  if (!url || !key) throw new HttpError(412, 'Add the target URL and its service role key first.', 'no_target_key');
  return { base: `${url}/storage/v1`, headers: { Authorization: `Bearer ${key}`, apikey: key } };
}

function inventory(projectId: string): StoredObject[] {
  const objects = readJsonFile<StoredObject[] | null>(inventoryFile(projectId), null);
  if (!objects) throw new HttpError(409, 'Read from Lovable first.', 'no_inventory');
  return objects;
}

export function planStorageCopy(projectId: string) {
  const ref = targetRef(projectId);
  targetStorage(projectId);
  const state = requireState(projectId);
  const objects = inventory(projectId);
  const bytes = objects.reduce((sum, item) => sum + item.size, 0);
  return {
    summary: [
      `Create ${state.read?.buckets.length ?? 0} bucket(s) in Supabase project ${ref} with the same settings, and copy ${objects.length} file(s) (${(bytes / GB).toFixed(2)} GB) into them.`,
      'Files are downloaded from the app through short-lived links, kept as a backup copy on this server, then uploaded. Files already in the new project with the same name are replaced.',
    ],
    phrase: `copy storage into ${ref}`,
  };
}

async function retry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt * attempt));
    }
  }
}

async function downloadTo(file: string, url: string, expected: number) {
  await assertPublicUrl(url);
  const res = await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`download answered ${res.status}`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.part`;
  const out = fs.createWriteStream(partial, { mode: 0o600 });
  await new Promise<void>((resolve, reject) => {
    Readable.fromWeb(res.body as never).on('error', reject).pipe(out).on('error', reject).on('finish', () => resolve());
  });
  const size = fs.statSync(partial).size;
  if (expected && size !== expected) { fs.rmSync(partial, { force: true }); throw new Error(`got ${size} of ${expected} bytes`); }
  fs.renameSync(partial, file);
}

export async function copyStorage(projectId: string, log: (line: string) => void) {
  const ref = targetRef(projectId);
  const target = targetStorage(projectId);
  const state = requireState(projectId);
  const objects = inventory(projectId);
  const buckets = state.read?.buckets ?? [];
  const totalBytes = objects.reduce((sum, item) => sum + item.size, 0);
  const root = backupRoot(projectId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stats = fs.statfsSync(root);
  if (stats.bavail * stats.bsize < totalBytes + 2 * GB) throw new HttpError(507, `Not enough disk space for the backup copy: ${(totalBytes / GB).toFixed(1)} GB needed plus 2 GB spare.`, 'no_space');

  for (const bucket of buckets) {
    const body = JSON.stringify({ id: bucket.id, name: bucket.name, public: bucket.public, file_size_limit: bucket.file_size_limit, allowed_mime_types: bucket.allowed_mime_types });
    const created = await fetch(`${target.base}/bucket`, { method: 'POST', headers: { ...target.headers, 'Content-Type': 'application/json' }, body });
    if (!created.ok) {
      const text = await created.text();
      if (!/already exists|Duplicate|409/i.test(text) && created.status !== 409) throw new Error(`Creating bucket ${bucket.id} answered ${created.status}: ${text.slice(0, 200)}`);
      await fetch(`${target.base}/bucket/${encodeURIComponent(bucket.id)}`, { method: 'PUT', headers: { ...target.headers, 'Content-Type': 'application/json' }, body });
    }
    log(`Bucket ${bucket.id} ready (${bucket.public ? 'public' : 'private'}).`);
  }

  let done = 0;
  let bytes = 0;
  const failed: string[] = [];
  const byBucket = new Map<string, StoredObject[]>();
  for (const item of objects) byBucket.set(item.bucket, [...(byBucket.get(item.bucket) ?? []), item]);
  for (const [bucket, items] of byBucket) {
    for (let i = 0; i < items.length; i += 100) {
      const batch = items.slice(i, i + 100);
      const missing = batch.filter((item) => {
        const file = path.join(root, bucket, item.path);
        return !(fs.existsSync(file) && fs.statSync(file).size === item.size);
      });
      const links = new Map<string, string>();
      if (missing.length) {
        const { signed, base } = await retry(() => callFunction<{ signed: { path: string; signedURL?: string; error?: string | null }[]; base: string }>(projectId, 'sign', { bucket, paths: missing.map((item) => item.path) }));
        for (const entry of signed) if (entry.signedURL) links.set(entry.path, new URL(entry.signedURL.replace(/^\/?/, ''), `${base}/`).toString());
      }
      let next = 0;
      const worker = async () => {
        while (next < batch.length) {
          const item = batch[next++];
          const file = path.join(root, bucket, item.path);
          try {
            if (!(fs.existsSync(file) && fs.statSync(file).size === item.size)) {
              const link = links.get(item.path);
              if (!link) throw new Error('no download link');
              await retry(() => downloadTo(file, link, item.size));
            }
            await retry(async () => {
              const res = await fetch(`${target.base}/object/${encodeURIComponent(bucket)}/${encodePath(item.path)}`, {
                method: 'POST',
                headers: { ...target.headers, 'Content-Type': item.mimetype || 'application/octet-stream', 'x-upsert': 'true', ...(item.cacheControl ? { 'cache-control': /^\d+$/.test(item.cacheControl) ? `max-age=${item.cacheControl}` : item.cacheControl } : {}), 'Content-Length': String(fs.statSync(file).size) },
                body: Readable.toWeb(fs.createReadStream(file)) as never,
                duplex: 'half',
              } as RequestInit);
              if (!res.ok) throw new Error(`upload answered ${res.status}: ${(await res.text()).slice(0, 150)}`);
            });
            bytes += item.size;
          } catch (error) {
            failed.push(`${bucket}/${item.path}: ${(error as Error).message}`);
          }
          done += 1;
          if (done % 25 === 0 || done === objects.length) log(`${done} of ${objects.length} files, ${(bytes / 1048576).toFixed(0)} MB${failed.length ? `, ${failed.length} failed` : ''}`);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    }
  }
  for (const line of failed.slice(0, 20)) log(`Failed: ${line}`);
  saveState(projectId, { ...requireState(projectId), copies: { ...requireState(projectId).copies, storage: { at: new Date().toISOString(), ref, buckets: buckets.length, objects: done - failed.length, bytes, failed: failed.length } } });
  if (failed.length) throw new Error(`${failed.length} file(s) did not copy. Run the copy again: files already done are skipped.`);
  log(`All ${objects.length} files copied into ${ref}. A backup copy is kept on this server.`);
  return { copied: objects.length, bytes };
}

export async function verifyStorage(projectId: string) {
  const target = targetStorage(projectId);
  const objects = inventory(projectId);
  const buckets = requireState(projectId).read?.buckets ?? [];
  const rows = [];
  for (const bucket of buckets) {
    const found = await listAll(async (name, prefix, offset) => {
      const res = await fetch(`${target.base}/object/list/${encodeURIComponent(name)}`, { method: 'POST', headers: { ...target.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }) });
      if (!res.ok) return [];
      return (await res.json()) as Record<string, unknown>[];
    }, bucket.id);
    const expected = objects.filter((item) => item.bucket === bucket.id);
    const expectedBytes = expected.reduce((sum, item) => sum + item.size, 0);
    const actualBytes = found.reduce((sum, item) => sum + item.size, 0);
    rows.push({ bucket: bucket.id, expected: expected.length, actual: found.length, expectedBytes, actualBytes, ok: found.length >= expected.length && actualBytes >= expectedBytes });
  }
  return rows;
}

export function sourceRefOf(projectId: string) {
  return readState(projectId)?.sourceRef ?? null;
}

export function vaultSecrets(projectId: string): { name: string; description: string | null; secret: string }[] {
  const raw = getSecret(secretKey(projectId, 'vault'));
  return raw ? JSON.parse(raw) : [];
}

/** Sets the capture state from a FAILSAFE kit backup (no live function; files already on disk). */
export function adoptCapture(projectId: string, input: { sourceRef: string; read: NonNullable<CaptureState['read']>; objects: StoredObject[] }) {
  const previous = readState(projectId);
  fs.mkdirSync(captureDir(projectId), { recursive: true, mode: 0o700 });
  writeJsonFile(inventoryFile(projectId), input.objects);
  saveState(projectId, {
    sessionId: previous?.sessionId ?? 'kit',
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    expiresAt: previous?.expiresAt ?? new Date(0).toISOString(),
    functionUrl: previous?.functionUrl ?? null,
    sourceRef: input.sourceRef,
    code: previous?.code ?? '',
    read: input.read,
    copies: previous?.copies,
  });
}

export function oldKeys(projectId: string): { anonKey: string | null; serviceKey: string | null } {
  const raw = getSecret(secretKey(projectId, 'oldKeys'));
  return raw ? JSON.parse(raw) : { anonKey: null, serviceKey: null };
}

export function capturedDbUrl(projectId: string): string | null {
  return getSecret(secretKey(projectId, 'dbUrl'));
}

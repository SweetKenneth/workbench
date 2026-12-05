#!/usr/bin/env node
// End-to-end test of the FAILSAFE v2 kit: the in-app edge function (real Deno, real postgres.js
// against PostgreSQL with pgvector), the admin page's runner (the same file Lovable installs),
// the browser zip, the 7-day Workbench link, and Workbench importing and restoring the backup.
// Stand-ins: Storage API with auth check, Management API, engine health (scripts/test/fake-supabase.mjs).
//
//   node scripts/test/e2e-kit.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { management, storage } from './fake-supabase.mjs';

if (fs.existsSync('/usr/lib/postgresql/17/bin')) process.env.PATH = `/usr/lib/postgresql/17/bin:${process.env.PATH}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const dist = path.join(repoRoot, 'gateway/dist/src');
const PG = ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres'];
const psql = (db, q) => execFileSync('psql', [...PG, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', q], { encoding: 'utf8' }).trim();
const psqlFile = (db, file, vars = {}) => execFileSync('psql', [...PG, '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-d', db, '-f', file], { encoding: 'utf8' });
const pass = (text) => console.log(`PASS ${text}`);
const jwt = (claims) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${crypto.randomBytes(24).toString('base64url')}`;

const OLD_REF = 'oldlovable123';
const OLD_URL = `https://${OLD_REF}.supabase.co`;
const oldAnon = jwt({ ref: OLD_REF, role: 'anon' });
const oldService = jwt({ ref: OLD_REF, role: 'service_role' });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-kit-'));
const PASSPHRASE = 'correct horse battery 9';

for (const db of ['kit_source', 'kit_target']) {
  execFileSync('dropdb', [...PG, '--if-exists', db]);
  execFileSync('createdb', [...PG, db]);
  psqlFile(db, path.join(here, 'fixtures/supabase-shape.sql'));
}
psqlFile('kit_source', path.join(here, 'fixtures/lovable-app.sql'), { old_url: OLD_URL, old_service: oldService });
// An enum, a view, a generated column and an identity column: schema pieces the snapshot must rebuild
psql('kit_source', `create type public.mood as enum ('calm', 'busy');
  create table public.journal (id bigint generated always as identity primary key, user_id uuid references auth.users(id), mood public.mood default 'calm', words text, length int generated always as (char_length(words)) stored);
  insert into public.journal (user_id, mood, words) values ('11111111-1111-1111-1111-111111111111', 'busy', 'Shipping FAILSAFE'), ('11111111-1111-1111-1111-111111111111', 'calm', 'Done');
  create view public.journal_busy with (security_invoker = true) as select id, words from public.journal where mood = 'busy';`);

const voice = crypto.randomBytes(300 * 1024);
const ADMIN = jwt({ sub: 'admin', role: 'authenticated' });
const NOBODY = jwt({ sub: 'someone', role: 'authenticated' });
const source = await storage({
  serviceKey: oldService,
  users: { [ADMIN]: 'Kenneth@Example.com', [NOBODY]: 'someone@example.com' },
  buckets: [
    { id: 'avatars', name: 'avatars', public: true, file_size_limit: null, allowed_mime_types: null },
    { id: 'maize-voice', name: 'maize-voice', public: false, file_size_limit: 52428800, allowed_mime_types: ['audio/mp4'] },
  ],
  files: {
    'avatars/kenneth/face.png': { body: crypto.randomBytes(2048), mimetype: 'image/png' },
    'maize-voice/maize/kenneth/2026-11-29.m4a': { body: voice, mimetype: 'audio/mp4' },
    'maize-voice/maize/robin/first note.m4a': { body: crypto.randomBytes(1500), mimetype: 'audio/mp4' },
  },
});
const newService = jwt({ ref: 'local-target', role: 'service_role' });
const target = await storage({ serviceKey: newService });
const TOKEN = `sbp_${crypto.randomBytes(20).toString('hex')}`;
const mgmt = await management({ token: TOKEN, keys: { anon: jwt({ ref: 'local-target', role: 'anon' }), service: newService } });

// ---------------------------------------------------------------- the kit function under Deno
const fnDir = path.join(work, 'fn');
fs.mkdirSync(fnDir, { recursive: true });
fs.copyFileSync(path.join(repoRoot, 'failsafe-kit/supabase/functions/failsafe/index.ts'), path.join(fnDir, 'index.ts'));
const port = 19000 + Math.floor(Math.random() * 900);
fs.writeFileSync(path.join(fnDir, 'run.ts'), `const serve = Deno.serve; (Deno as any).serve = (h: any) => serve({ port: ${port}, hostname: "127.0.0.1", onListen() {} }, h);\nawait import("./index.ts");\n`);
const fn = spawn('deno', ['run', '--quiet', '--no-check', '--allow-net', '--allow-env', '--allow-read', '--allow-sys', path.join(fnDir, 'run.ts')], {
  env: {
    PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: process.env.DENO_DIR || '/tmp/denotest/cache', DENO_TLS_CA_STORE: 'system', DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1',
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? '', HTTP_PROXY: process.env.HTTP_PROXY ?? '', NO_PROXY: '127.0.0.1,localhost',
    SUPABASE_URL: source.url, SUPABASE_ANON_KEY: oldAnon, SUPABASE_SERVICE_ROLE_KEY: oldService,
    SUPABASE_DB_URL: 'postgresql://postgres@127.0.0.1:5433/kit_source?sslmode=disable',
    FAILSAFE_ADMIN_EMAILS: 'kenneth@example.com',
    OPENAI_API_KEY: 'sk-test-openai', MAIZE_VOICE_ID: 'voice-maize-01', LOVABLE_API_KEY: 'lov-123',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
process.on('exit', () => fn.kill());
const fnUrl = `http://127.0.0.1:${port}/functions/v1/failsafe`;
for (let i = 0; i < 300; i += 1) { try { await fetch(fnUrl, { method: 'OPTIONS' }); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
const call = (token) => async (op, body = {}) => {
  const res = await fetch(fnUrl, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...body }) });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error ?? `status ${res.status}`);
  return json;
};
await assert.rejects(call(NOBODY)('list'), /Only FAILSAFE admins/);
pass('kit function refuses a signed-in user who is not in FAILSAFE_ADMIN_EMAILS');

// ---------------------------------------------------------------- the admin page's runner
const runnerJs = path.join(work, 'failsafeRunner.mjs');
execFileSync(path.join(repoRoot, 'web/node_modules/.bin/esbuild'), [path.join(repoRoot, 'failsafe-kit/src/components/failsafe/failsafeRunner.ts'), '--format=esm', `--outfile=${runnerJs}`, '--log-level=error']);
const { runBackup, buildZip } = await import(runnerJs);
const invoke = call(ADMIN);
const progress = [];
const result = await runBackup(invoke, { passphrase: PASSPHRASE, onProgress: (p) => progress.push(p) });
assert.equal(result.files, 3);
assert.equal(result.secretsIncluded, true);
const manifest = JSON.parse(source.state.files.get(`failsafe-backups/${result.id}/MANIFEST.json`).body.toString());
const rowsOf = (name) => manifest.tables.find((t) => `${t.schema}.${t.table}` === name).rows;
assert.equal(rowsOf('public.messages'), 250);
assert.equal(rowsOf('brain.memories'), 2);
assert.equal(rowsOf('auth.users'), 2);
assert.equal(rowsOf('auth.mfa_factors'), 1);
assert.ok(!manifest.tables.some((t) => t.table === 'sessions'), 'sessions are not backed up');
assert.ok(!manifest.tables.find((t) => t.table === 'journal').columns.includes('length'), 'generated column left to the database');
const secretsFile = source.state.files.get(`failsafe-backups/${result.id}/secrets.enc.json`).body.toString();
assert.ok(!secretsFile.includes('sk-test-openai') && !secretsFile.includes(oldService));
const pre = source.state.files.get(`failsafe-backups/${result.id}/schema-pre.sql`).body.toString();
const post = source.state.files.get(`failsafe-backups/${result.id}/schema-post.sql`).body.toString();
assert.match(pre, /CREATE TYPE "public"\."mood" AS ENUM/);
assert.match(pre, /CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "public"/);
assert.match(post, /CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth\.users/);
assert.match(post, /CREATE POLICY "voices are private" ON "storage"\."objects"/);
pass(`admin page runner: backup ${result.id} in ${manifest.tables.reduce((n, t) => n + t.parts.length, 0)} slices, ${result.rows} rows, 3 files; schema snapshot has enum, vector in public, sign-up trigger, storage policies; secrets encrypted`);

// Browser zip
const parts = await buildZip(invoke, result.id, fetch);
const zipFile = path.join(work, `${result.id}.zip`);
fs.writeFileSync(zipFile, Buffer.concat(parts.map((p) => Buffer.from(p))));
const tested = execFileSync('unzip', ['-t', zipFile], { encoding: 'utf8' });
assert.match(tested, /No errors detected/);
assert.match(execFileSync('unzip', ['-l', zipFile], { encoding: 'utf8' }), /storage\/maize-voice\/maize\/robin\/first note\.m4a/);
pass('Download zip: a valid zip with MANIFEST, schema, data slices, secrets and every storage file');

const { url: importUrl } = await invoke('link', { id: result.id });
assert.ok(importUrl.startsWith(source.url));
pass('Copy Workbench link: a signed 7-day import link');

// ---------------------------------------------------------------- Workbench side
const projectsDir = path.join(work, 'projects');
const repo = path.join(projectsDir, 'mrphbl');
fs.mkdirSync(path.join(repo, 'supabase'), { recursive: true });
fs.writeFileSync(path.join(repo, 'supabase/config.toml'), `project_id = "${OLD_REF}"\n`);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
const engine = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ patchLevel: 'workbench-5', projectsDir })); });
await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve));
Object.assign(process.env, {
  WORKBENCH_ENV_FILE: '/dev/null', WORKBENCH_DATA_DIR: path.join(work, 'data'), WORKBENCH_SECRET_KEY: crypto.randomBytes(32).toString('base64'),
  WORKBENCH_ENGINE_URL: `http://127.0.0.1:${engine.address().port}`, WORKBENCH_TEST_ALLOW_LOCAL_LINKS: '1', WORKBENCH_TEST_ALLOW_LOCAL_DB: '1', WORKBENCH_SUPABASE_API_URL: mgmt.url,
});
const { checkEngine } = await import(`${dist}/engine.js`);
const { writeMeta, readMeta } = await import(`${dist}/projects.js`);
const { setSecret } = await import(`${dist}/secrets.js`);
const database = await import(`${dist}/database.js`);
const kit = await import(`${dist}/kit.js`);
const capture = await import(`${dist}/capture.js`);
assert.equal((await checkEngine()).ok, true);
writeMeta({ ...readMeta('mrphbl'), source: 'github', profile: { supabase: { projectRef: OLD_REF, migrations: [] } } });

// The zip, uploaded
const zipBytes = fs.readFileSync(zipFile);
const req = Readable.from([zipBytes]); req.headers = { 'content-length': String(zipBytes.length) };
const fromZip = await database.uploadSource('mrphbl', req, `${result.id}.zip`);
assert.equal(fromZip.kind, 'failsafe2');
assert.equal(fromZip.inspection.ok, true, JSON.stringify(fromZip.inspection.problems));
// The link, downloaded straight to the server
const lines = [];
const { source: fromLink } = await database.downloadSource('mrphbl', importUrl, (line) => lines.push(line));
assert.equal(fromLink.kind, 'failsafe2');
assert.equal(fromLink.inspection.ok, true, JSON.stringify(fromLink.inspection.problems));
assert.equal(fromLink.inspection.storageFiles, 3);
assert.equal(fromLink.inspection.totalRows, manifest.tables.reduce((n, t) => n + t.rows, 0));
pass('Workbench imports the backup both ways (zip upload and link) and verifies every slice against its SHA-256');

assert.throws(() => kit.useKitBackup('mrphbl', database.kitSourceDir('mrphbl', fromLink.id), 'wrong passphrase'), /Wrong passphrase/);
const used = kit.useKitBackup('mrphbl', database.kitSourceDir('mrphbl', fromLink.id), PASSPHRASE);
assert.deepEqual([used.secrets, used.vault, used.files], [3, 2, 3]);
pass('Use for storage and secrets: wrong passphrase refused; with it, 3 secrets, 2 Vault entries and 3 files ready');

await database.setTarget('mrphbl', { url: target.url, serviceKey: newService, dbUrl: 'postgresql://postgres@127.0.0.1:5433/kit_target?sslmode=disable' });
setSecret('supabase.accessToken', TOKEN);
const restoreLog = [];
const report = await database.runStep('mrphbl', 'restore_failsafe2', fromLink.id, (line) => restoreLog.push(line)).catch((error) => { console.log(restoreLog.slice(-25).join('\n')); throw error; });
const T = (q) => psql('kit_target', q);
assert.equal(T('select count(*) from auth.users'), '2');
assert.equal(T("select encrypted_password from auth.users where email = 'kenneth@example.com'"), psql('kit_source', "select encrypted_password from auth.users where email = 'kenneth@example.com'"));
assert.equal(T("select friendly_name from auth.mfa_factors where factor_type = 'webauthn'"), 'Face ID');
assert.equal(T('select count(*) from auth.sessions'), '0');
assert.equal(T('select count(*) from public.messages'), '250');
assert.equal(T("select content from brain.match_memories('[0.1,0.2,0.31]', 1)"), 'Likes short answers');
assert.equal(T("select count(*) from pg_indexes where schemaname = 'brain' and indexdef like '%hnsw%'"), '1');
assert.equal(T("select string_agg(words || ':' || length, ',' order by id) from public.journal"), 'Shipping FAILSAFE:17,Done:4');
assert.equal(T('select count(*) from public.journal_busy'), '1');
T("insert into public.journal (user_id, words) values ('11111111-1111-1111-1111-111111111111', 'next')");
assert.equal(T("select id from public.journal where words = 'next'"), '3', 'identity continues after the restored rows');
T("insert into public.messages (user_id, body) values ('11111111-1111-1111-1111-111111111111', 'after')");
assert.equal(T("select id from public.messages where body = 'after'"), '251', 'sequence continues after the restored rows');
T("insert into auth.users (id, email, raw_user_meta_data) values ('55555555-5555-5555-5555-555555555555', 'new@example.com', '{\"full_name\":\"New\"}')");
assert.equal(T("select display_name from public.profiles where id = '55555555-5555-5555-5555-555555555555'"), 'New');
assert.equal(T("select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'"), '2');
assert.equal(T("select count(*) from pg_policies where tablename = 'profiles'"), '1');
assert.equal(T("select relrowsecurity from pg_class where oid = 'public.profiles'::regclass"), 't');
assert.equal(T("select count(*) from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'messages'"), '1');
const host = new URL(target.url).host;
assert.equal(T("select decrypted_secret from vault.decrypted_secrets where name = 'edge_service_key'"), newService);
assert.ok(T("select avatar_url from public.profiles where display_name = 'Kenneth'").startsWith(`https://${host}/`));
assert.ok(report.tables.every((t) => t.ok), JSON.stringify(report.tables));
assert.ok(report.warnings.some((w) => /pg_cron is not on/.test(w)));
pass(`restore: logins with the same hashes and the Face ID passkey, ${report.tables.length} tables with matching counts, enum, view, generated and identity columns, sequences continue, sign-up trigger fires, RLS and policies, realtime, Vault and links re-pointed`);

await capture.copyStorage('mrphbl', () => undefined);
assert.ok(target.state.files.get('maize-voice/maize/kenneth/2026-11-29.m4a').body.equals(voice));
await capture.copySecrets('mrphbl', ['MAIZE_VOICE_ID', 'OPENAI_API_KEY'], () => undefined);
assert.equal(mgmt.state.secrets.get('MAIZE_VOICE_ID'), 'voice-maize-01');
pass('storage files and secrets copied into the new project from the kit backup (no live function needed)');

assert.equal((await invoke('list')).backups[0].id, result.id);
const deleted = await invoke('delete', { id: result.id });
assert.ok(deleted.deleted > 5);
assert.equal((await invoke('list')).backups.length, 0);
pass('backups listed and deleted from the app');

fn.kill(); engine.close(); source.close(); target.close(); mgmt.close();
fs.rmSync(work, { recursive: true, force: true });
console.log('All FAILSAFE kit checks passed.');

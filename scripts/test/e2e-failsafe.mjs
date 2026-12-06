#!/usr/bin/env node
// End-to-end test of FAILSAFE capture and the full restore, as one move of a Lovable-style app.
//
// Real: the generated capture function running under Deno, the gateway's capture, restore, storage
// copy, secrets copy and deploy code, pg_dump/pg_restore/psql against PostgreSQL 16 with pgvector.
// Stand-ins (scripts/test/fake-supabase.mjs): Storage API, REST OpenAPI, Management API, engine health.
// Needs: PostgreSQL on 127.0.0.1:5433 (user postgres, trust) with pgvector; deno on PATH; gateway built.
//
//   node scripts/test/e2e-failsafe.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { management, storage } from './fake-supabase.mjs';

// Same tool versions as the server: PostgreSQL 17 client first (the installer does this for the service)
if (fs.existsSync('/usr/lib/postgresql/17/bin')) process.env.PATH = `/usr/lib/postgresql/17/bin:${process.env.PATH}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../../gateway/dist/src');
const PG = ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres'];
const psql = (db, sqlText, vars = {}) => execFileSync('psql', [...PG, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-d', db, '-c', sqlText], { encoding: 'utf8' }).trim();
const psqlFile = (db, file, vars = {}) => execFileSync('psql', [...PG, '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-d', db, '-f', file], { encoding: 'utf8' });
const pass = (text) => console.log(`PASS ${text}`);
const jwt = (claims) => `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${crypto.randomBytes(24).toString('base64url')}`;

const OLD_REF = 'oldlovable123';
const OLD_URL = `https://${OLD_REF}.supabase.co`;
const oldAnon = jwt({ iss: 'supabase', ref: OLD_REF, role: 'anon' });
const oldService = jwt({ iss: 'supabase', ref: OLD_REF, role: 'service_role' });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-failsafe-'));

// ---------------------------------------------------------------- databases
for (const db of ['fs_source', 'fs_target']) {
  execFileSync('dropdb', [...PG, '--if-exists', db]);
  execFileSync('createdb', [...PG, db]);
  psqlFile(db, path.join(here, 'fixtures/supabase-shape.sql'));
}
psqlFile('fs_source', path.join(here, 'fixtures/lovable-app.sql'), { old_url: OLD_URL, old_service: oldService });

// ---------------------------------------------------------------- stand-ins
const voice = crypto.randomBytes(300 * 1024);
const source = await storage({
  serviceKey: oldService,
  buckets: [
    { id: 'avatars', name: 'avatars', public: true, file_size_limit: null, allowed_mime_types: null },
    { id: 'maize-voice', name: 'maize-voice', public: false, file_size_limit: 52428800, allowed_mime_types: ['audio/mp4', 'audio/mpeg'] },
  ],
  files: {
    'avatars/kenneth/face.png': { body: crypto.randomBytes(2048), mimetype: 'image/png' },
    'maize-voice/maize/kenneth/2026-11-29.m4a': { body: voice, mimetype: 'audio/mp4' },
    'maize-voice/maize/robin/first note.m4a': { body: crypto.randomBytes(1500), mimetype: 'audio/mp4', cacheControl: '60' },
  },
  openapi: {
    swagger: '2.0',
    paths: { '/': {}, '/profiles': { get: {}, post: {}, patch: {}, delete: {} }, '/messages': { get: {}, post: {} }, '/rpc/handle_new_user': { post: { parameters: [{ in: 'body', name: 'args', schema: { properties: {} } }] } } },
    definitions: {
      profiles: { required: ['id'], properties: { id: { type: 'string', format: 'uuid', description: 'Note:\nThis is a Primary Key.<pk/>' }, display_name: { type: 'string', format: 'text' }, avatar_url: { type: 'string', format: 'text' } } },
      messages: { required: ['id'], properties: { id: { type: 'integer', format: 'bigint' }, body: { type: 'string', format: 'text' } } },
    },
  },
});
const newAnon = jwt({ iss: 'supabase', ref: 'local-target', role: 'anon' });
const newService = jwt({ iss: 'supabase', ref: 'local-target', role: 'service_role' });
const target = await storage({ serviceKey: newService });
const ACCESS_TOKEN = `sbp_${crypto.randomBytes(20).toString('hex')}`;
const mgmt = await management({ token: ACCESS_TOKEN, keys: { anon: newAnon, service: newService } });

// The repository, as Lovable leaves it
const projectsDir = path.join(work, 'projects');
const repo = path.join(projectsDir, 'mrphbl');
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
write('package.json', '{"name":"mrphbl"}');
write('supabase/config.toml', `project_id = "${OLD_REF}"\n\n[functions.voice-chat]\nverify_jwt = false\n`);
write('supabase/functions/_shared/cors.ts', 'export const cors = { "Access-Control-Allow-Origin": "*" };\n');
write('supabase/functions/voice-chat/index.ts', 'import { cors } from "../_shared/cors.ts";\nconst key = Deno.env.get("OPENAI_API_KEY");\nconst voice = Deno.env.get("MAIZE_VOICE_ID");\nconst ai = "https://ai.gateway.lovable.dev/v1/chat";\nDeno.serve(() => new Response("ok", { headers: cors }));\n');
write('supabase/functions/remember/index.ts', 'Deno.serve(async () => new Response(Deno.env.get("STRIPE_SECRET_KEY") ? "y" : "n"));\n');
write('src/integrations/supabase/client.ts', `export const SUPABASE_URL = "${OLD_URL}";\nexport const SUPABASE_PUBLISHABLE_KEY = "${oldAnon}";\n`);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: repo });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'app'], { cwd: repo });
execFileSync('git', ['checkout', '-q', '-b', 'wb/move-test'], { cwd: repo });
execFileSync('git', ['config', 'user.name', 'Workbench'], { cwd: repo });
execFileSync('git', ['config', 'user.email', 'wb@localhost'], { cwd: repo });

const engine = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ patchLevel: 'workbench-6', projectsDir })); });
await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve));

Object.assign(process.env, {
  WORKBENCH_ENV_FILE: '/dev/null',
  WORKBENCH_DATA_DIR: path.join(work, 'data'),
  WORKBENCH_SECRET_KEY: crypto.randomBytes(32).toString('base64'),
  WORKBENCH_ENGINE_URL: `http://127.0.0.1:${engine.address().port}`,
  WORKBENCH_TEST_ALLOW_LOCAL_LINKS: '1',
  WORKBENCH_TEST_ALLOW_LOCAL_DB: '1',
  WORKBENCH_SUPABASE_API_URL: mgmt.url,
});
const { checkEngine } = await import(`${dist}/engine.js`);
const { writeMeta, readMeta } = await import(`${dist}/projects.js`);
const { setSecret, getSecret } = await import(`${dist}/secrets.js`);
const capture = await import(`${dist}/capture.js`);
const database = await import(`${dist}/database.js`);
const deploy = await import(`${dist}/functions-deploy.js`);
assert.equal((await checkEngine()).ok, true);
writeMeta({ ...readMeta('mrphbl'), source: 'github', profile: { supabase: { projectRef: OLD_REF, migrations: [], functions: ['voice-chat', 'remember'], clientEnvNames: [] } } });

// ---------------------------------------------------------------- capture function under Deno
const started = capture.startCapture('mrphbl');
assert.ok(started.prompt.includes('verify_jwt = false') && started.prompt.includes('Deno.serve'));
assert.equal(started.session.functionUrl, `https://${OLD_REF}.supabase.co/functions/v1/failsafe-capture`, 'link guessed from the repository');
const fnFile = path.join(work, 'fn', 'index.ts');
fs.mkdirSync(path.dirname(fnFile), { recursive: true });
fs.writeFileSync(fnFile, capture.readState('mrphbl').code);
const fnPort = 18000 + Math.floor(Math.random() * 1000);
const fnRunner = path.join(work, 'fn', 'run.ts');
fs.writeFileSync(fnRunner, `const serve = Deno.serve; (Deno as any).serve = (h: any) => serve({ port: ${fnPort}, hostname: "127.0.0.1", onListen() {} }, h);\nawait import("./index.ts");\n`);
const fn = spawn('deno', ['run', '--quiet', '--allow-net', '--allow-env', '--allow-read', fnRunner], {
  env: {
    PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: path.join(work, 'deno'), DENO_NO_UPDATE_CHECK: '1',
    SUPABASE_URL: source.url, SUPABASE_ANON_KEY: oldAnon, SUPABASE_SERVICE_ROLE_KEY: oldService,
    SUPABASE_DB_URL: 'postgresql://postgres@127.0.0.1:5433/fs_source?sslmode=disable',
    OPENAI_API_KEY: 'sk-test-openai', STRIPE_SECRET_KEY: 'sk_test_stripe', MAIZE_VOICE_ID: 'voice-maize-01', LOVABLE_API_KEY: 'lov-123',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
process.on('exit', () => fn.kill());
const fnUrl = `http://127.0.0.1:${fnPort}/functions/v1/failsafe-capture`;
for (let i = 0; i < 100; i += 1) { try { await fetch(fnUrl, { method: 'POST' }); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
capture.setFunctionUrl('mrphbl', fnUrl);
assert.equal((await fetch(fnUrl, { method: 'POST', headers: { 'x-failsafe-token': 'wrong' }, body: '{"op":"secrets"}' })).status, 404);
const raw = await (await fetch(fnUrl, { method: 'POST', headers: { 'x-failsafe-token': getSecret('capture.mrphbl.token') }, body: '{"op":"secrets"}' })).text();
assert.ok(!raw.includes('sk-test-openai') && JSON.parse(raw).alg === 'RSA-OAEP-256+A256GCM');
pass('capture function runs under Deno: wrong password gets 404, answers are sealed (no secret readable on the wire)');

// ---------------------------------------------------------------- read everything
const lines = [];
const read = await capture.readEverything('mrphbl', (line) => lines.push(line));
assert.deepEqual(read.secretNames, ['LOVABLE_API_KEY', 'MAIZE_VOICE_ID', 'OPENAI_API_KEY', 'STRIPE_SECRET_KEY']);
assert.deepEqual(read.lovableOnly, ['LOVABLE_API_KEY']);
assert.ok(read.skippedNames.includes('SUPABASE_SERVICE_ROLE_KEY'));
assert.equal(read.objects, 3);
assert.equal(read.vault.count, 2);
assert.ok(read.extensions.includes('vector'));
assert.ok(read.database && read.database.bytes > 1000, `database copied: ${read.databaseError}`);
const map = path.join(repo, 'failsafe');
const mapText = fs.readdirSync(map).map((name) => fs.readFileSync(path.join(map, name), 'utf8')).join('\n');
for (const value of ['sk-test-openai', 'sk_test_stripe', 'voice-maize-01', 'lov-123', oldService]) assert.ok(!mapText.includes(value), 'no secret value in the map');
assert.match(fs.readFileSync(path.join(map, 'schema.sql'), 'utf8'), /CREATE TABLE brain\.memories/);
assert.match(fs.readFileSync(path.join(map, 'README.md'), 'utf8'), /OPENAI_API_KEY: used by voice-chat/);
assert.match(fs.readFileSync(path.join(map, 'MIGRATION.md'), 'utf8'), /Lovable AI gateway[\s\S]*voice-chat/);
assert.match(fs.readFileSync(path.join(map, 'api.md'), 'utf8'), /supabase\.from\('profiles'\)/);
assert.match(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }), /FAILSAFE: backend map/);
pass(`read everything: 4 secrets (Lovable-only flagged), full database copy, 2 Vault entries, 3 files in 2 buckets, API map committed on the working branch with no secret values`);

// ---------------------------------------------------------------- full restore
await database.setTarget('mrphbl', { url: target.url, serviceKey: newService, dbUrl: 'postgresql://postgres@127.0.0.1:5433/fs_target?sslmode=disable' });
setSecret('supabase.accessToken', ACCESS_TOKEN);
const restoreLog = [];
const report = await database.runStep('mrphbl', 'restore_pgdump', read.database.sourceId, (line) => restoreLog.push(line));
const T = (q) => psql('fs_target', q);
assert.equal(T('select count(*) from auth.users'), '2');
assert.equal(T('select count(*) from auth.identities'), '2');
assert.equal(T("select friendly_name from auth.mfa_factors where factor_type = 'webauthn'"), 'Face ID');
assert.equal(T('select count(*) from auth.sessions'), '0', 'sessions are not carried over');
assert.equal(T("select encrypted_password from auth.users where email = 'kenneth@example.com'"), psql('fs_source', "select encrypted_password from auth.users where email = 'kenneth@example.com'"));
pass('logins: users, identities and the Face ID passkey restored with the same password hashes; old sessions left behind');
assert.equal(T('select count(*) from public.messages'), '250');
assert.equal(T('select count(*) from brain.memories'), '2');
assert.equal(T("select content from brain.match_memories('[0.1,0.2,0.31]', 1)"), 'Likes short answers');
assert.equal(T("select count(*) from pg_indexes where schemaname = 'brain' and indexdef like '%hnsw%'"), '1');
assert.equal(T("select extnamespace::regnamespace::text from pg_extension where extname = 'vector'"), 'public', 'vector kept in its original schema');
pass('app data: public and the brain schema, 250 messages, vector memories with their HNSW index and the similarity function working');
T("insert into auth.users (id, email, raw_user_meta_data) values ('55555555-5555-5555-5555-555555555555', 'new@example.com', '{\"full_name\":\"New\"}')");
assert.equal(T("select display_name from public.profiles where id = '55555555-5555-5555-5555-555555555555'"), 'New');
assert.equal(T("select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'"), '2');
assert.equal(T("select count(*) from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'messages'"), '1');
pass('sign-up trigger on auth.users works in the new project; both storage policies and realtime on messages restored');
const host = new URL(target.url).host;
assert.ok(T("select avatar_url from public.profiles where display_name = 'Kenneth'").startsWith(`https://${host}/storage/v1/object/public/avatars/`));
assert.equal(T("select decrypted_secret from vault.decrypted_secrets where name = 'edge_service_key'"), newService);
assert.equal(T("select decrypted_secret from vault.decrypted_secrets where name = 'nightly_url'"), `https://${host}/functions/v1/nightly`);
assert.equal(psql('fs_target', `select count(*) from public.profiles where avatar_url like '%${OLD_REF}%'`), '0');
pass('re-pointed: stored file links, and Vault entries (service key and function address) now name the new project');
assert.ok(report.tables.every((row) => row.ok), JSON.stringify(report.tables));
assert.ok(report.warnings.some((w) => /pg_cron is not on/.test(w)), 'scheduled jobs reported when pg_cron is off');
pass(`row counts checked for ${report.tables.length} tables, all match; scheduled job reported because pg_cron is off in the target`);

// ---------------------------------------------------------------- storage, secrets, functions
const storageLog = [];
await capture.copyStorage('mrphbl', (line) => storageLog.push(line));
assert.equal(target.state.buckets.get('maize-voice').public, false);
assert.deepEqual(target.state.buckets.get('maize-voice').allowed_mime_types, ['audio/mp4', 'audio/mpeg']);
assert.ok(target.state.files.get('maize-voice/maize/kenneth/2026-11-29.m4a').body.equals(voice));
assert.ok(target.state.files.has('maize-voice/maize/robin/first note.m4a'));
assert.ok(fs.existsSync(path.join(capture.backupRoot('mrphbl'), 'maize-voice/maize/kenneth/2026-11-29.m4a')));
const verified = await capture.verifyStorage('mrphbl');
assert.ok(verified.every((row) => row.ok), JSON.stringify(verified));
const before = target.state.uploads.length;
await capture.copyStorage('mrphbl', () => undefined);
assert.equal(target.state.uploads.length, before + 3, 'second run re-uploads from the backup copy without downloading again');
pass('storage: buckets with the same settings, every file byte-identical (names with spaces too), backup copy kept, verify matches');
const secretNames = read.secretNames.filter((name) => !read.lovableOnly.includes(name));
await capture.copySecrets('mrphbl', secretNames, () => undefined);
assert.equal(mgmt.state.secrets.get('OPENAI_API_KEY'), 'sk-test-openai');
assert.equal(mgmt.state.secrets.has('LOVABLE_API_KEY'), false);
pass('secrets: 3 copied through the Management API with their values; the Lovable-only key left behind');
const deployable = deploy.deployableFunctions('mrphbl').map((item) => item.name);
assert.deepEqual(deployable, ['remember', 'voice-chat'], 'the capture function is never deployed');
await deploy.deployFunctions('mrphbl', deployable, () => undefined);
const voiceDeploy = mgmt.state.deploys.find((item) => item.slug === 'voice-chat');
assert.equal(voiceDeploy.metadata.entrypoint_path, 'supabase/functions/voice-chat/index.ts');
assert.equal(voiceDeploy.metadata.verify_jwt, false);
assert.ok(voiceDeploy.files.includes('supabase/functions/_shared/cors.ts'));
pass('edge functions: both deployed with their sign-in setting and shared code, in the Supabase CLI request format');

// ---------------------------------------------------------------- ending the session
capture.endCapture('mrphbl');
assert.equal(getSecret('capture.mrphbl.secrets'), null);
assert.equal(getSecret('capture.mrphbl.dbUrl'), null);
await assert.rejects(capture.callFunction('mrphbl', 'secrets'), /ended/);
pass('end capture forgets the key, the password, the database address and every captured secret value');

fn.kill();
engine.close();
source.close(); target.close(); mgmt.close();
fs.rmSync(work, { recursive: true, force: true });
console.log('All FAILSAFE checks passed.');

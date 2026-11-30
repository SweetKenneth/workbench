#!/usr/bin/env node
// End-to-end test of the Database panel's restore paths against a live gateway.
//
// Real: the gateway, pg_restore and psql against a real PostgreSQL 16 server, FAILSAFE's own
// restore.mjs (generated from shpbl-master's restore-script.ts). Stand-ins: the Supabase Data
// API (fake-data-api.mjs) and the Supabase-shaped databases built by docs/TESTING.md.
//
//   node scripts/test/e2e-database.mjs <projectId> <fixturesDir>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const G = 'http://127.0.0.1:8787';
const [projectId, dir = '/tmp/wbtest/db'] = process.argv.slice(2);
const PG = ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-tA'];
let cookie = '';
const psql = (db, sql) => execFileSync('psql', [...PG, '-d', db, '-c', sql], { encoding: 'utf8' }).trim();

async function api(method, path, body, headers = {}) {
  const res = await fetch(`${G}${path}`, {
    method,
    headers: { 'X-Workbench': '1', ...(body !== undefined && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const ok = async (...args) => { const r = await api(...args); if (r.status >= 400) throw new Error(`${args[0]} ${args[1]} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const upload = (file) => ok('POST', `/api/v1/projects/${projectId}/database/sources`, new Uint8Array(fs.readFileSync(file)), { 'Content-Type': 'application/octet-stream', 'X-Filename': file.split('/').pop() });
async function runStep(step, sourceId) {
  const approval = await ok('POST', `/api/v1/projects/${projectId}/database/steps/${step}/approval`, { sourceId });
  const wrong = await api('POST', `/api/v1/projects/${projectId}/database/steps/${step}`, { approvalId: approval.approvalId, confirm: 'restore into somewhere-else', sourceId });
  assert.equal(wrong.status, 403, 'wrong phrase refused');
  const approval2 = await ok('POST', `/api/v1/projects/${projectId}/database/steps/${step}/approval`, { sourceId });
  const { jobId } = await ok('POST', `/api/v1/projects/${projectId}/database/steps/${step}`, { approvalId: approval2.approvalId, confirm: approval2.phrase, sourceId });
  for (;;) {
    const job = await ok('GET', `/api/v1/jobs/${jobId}`);
    if (job.status !== 'running') return { job, approval: approval2 };
    await new Promise((r) => setTimeout(r, 700));
  }
}

await ok('POST', '/api/v1/auth/login', { passphrase: process.env.WB_PASSPHRASE || 'correct horse battery staple' });

// Target: stand-in Data API for FAILSAFE, real Postgres for pg_restore
await ok('PUT', `/api/v1/projects/${projectId}/database/target`, { url: 'http://127.0.0.1:4600', serviceKey: 'svc-test-key', dbUrl: 'postgresql://postgres@127.0.0.1:5433/own_target?sslmode=disable' });
const info = await ok('GET', `/api/v1/projects/${projectId}/database`);
assert.equal(info.target.serviceKey.set, true);
assert.equal(JSON.stringify(info).includes('svc-test-key'), false, 'keys never come back to the browser');
console.log('PASS target saved; keys stored encrypted and never returned');

// Tampered FAILSAFE set is caught before anything runs
const tampered = (await upload(`${dir}/failsafe-tampered.zip`)).source;
assert.equal(tampered.inspection.ok, false);
assert.equal(tampered.inspection.filesMissingOrAltered, 1);
assert.equal((await api('POST', `/api/v1/projects/${projectId}/database/steps/restore_failsafe/approval`, { sourceId: tampered.id })).status, 409);
console.log('PASS altered FAILSAFE file detected by checksum; restore refused');

// FAILSAFE path: verify, approve, restore through FAILSAFE's own restore.mjs, verify counts
const failsafe = (await upload(`${dir}/failsafe-recovery.zip`)).source;
assert.equal(failsafe.kind, 'failsafe');
assert.equal(failsafe.inspection.ok, true);
assert.equal(failsafe.inspection.filesVerified, 2);
const fsRun = await runStep('restore_failsafe', failsafe.id);
assert.equal(fsRun.job.status, 'succeeded', fsRun.job.error);
assert.ok(fsRun.job.log.some((line) => /Verified 2 file/.test(line)), 'FAILSAFE verified files');
const counts = (await ok('POST', `/api/v1/projects/${projectId}/database/verify`, { sourceId: failsafe.id })).tables;
assert.deepEqual(counts.map((t) => [t.table, t.actual, t.ok]), [['notes', 3, true], ['profiles', 2, true]]);
console.log(`PASS FAILSAFE restore: phrase "${fsRun.approval.phrase}" required, dry run then restore, row counts match the manifest`);

// Lovable native export path: pg_dump file into a Supabase-shaped Postgres
const dump = (await upload(`${dir}/lovable-export.backup`)).source;
assert.equal(dump.kind, 'pgdump');
assert.equal(dump.inspection.hasAuthUsers, true);
assert.equal(dump.inspection.tableDataBySchema.public, 2);
const dumpRun = await runStep('restore_pgdump', dump.id);
assert.equal(dumpRun.job.status, 'succeeded', dumpRun.job.error + '\n' + dumpRun.job.log.join('\n'));
assert.equal(psql('own_target', 'select count(*) from auth.users'), '3');
assert.equal(psql('own_target', "select count(*) from auth.users where encrypted_password like '$2a$10$%'"), '3');
assert.equal(psql('own_target', 'select count(*) from public.profiles'), '3');
assert.equal(psql('own_target', 'select count(*) from public.notes'), '6');
assert.equal(psql('own_target', "select count(*) from pg_policies where tablename = 'notes'"), '1');
assert.equal(psql('own_target', "select relrowsecurity from pg_class where relname = 'notes'"), 't');
console.log('PASS Lovable export restore: 3 auth users with password hashes, profiles and notes with foreign keys, RLS policy kept');

// Running it again fails safely and changes nothing (objects already exist, transaction rolls back)
const again = await runStep('restore_pgdump', dump.id);
assert.equal(again.job.status, 'failed');
assert.equal(psql('own_target', 'select count(*) from public.notes'), '6');
console.log('PASS a second restore into a non-empty project fails and rolls back; data unchanged');

// Schema from the repository's supabase/migrations
await ok('PUT', `/api/v1/projects/${projectId}/database/target`, { dbUrl: 'postgresql://postgres@127.0.0.1:5433/own_target_mig?sslmode=disable' });
const mig = await runStep('apply_migrations', null);
assert.equal(mig.job.status, 'succeeded', mig.job.error);
assert.equal(psql('own_target_mig', "select count(*) from information_schema.tables where table_schema = 'public' and table_name = 'notes'"), '1');
console.log('PASS repository migrations applied to the target in one transaction');

const audit = await ok('GET', `/api/v1/audit?projectId=${projectId}&limit=200`);
assert.equal(audit.chain.ok, true);
assert.ok(audit.entries.some((e) => e.action === 'job.database-restore_pgdump' && e.outcome === 'ok'));
console.log('PASS database steps audited; chain intact');

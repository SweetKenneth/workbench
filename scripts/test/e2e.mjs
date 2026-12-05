#!/usr/bin/env node
// End-to-end test of the workspace stack, run against a live gateway + patched engine.
//
// What is real: the gateway, the patched Claudable engine, the Claude Agent SDK and Claude Code
// CLI, git, the Vite dev server and the preview proxy. What is substituted: the model (the
// scripted endpoint in fake-model.mjs) and GitHub (local bare repositories through
// WORKBENCH_GIT_HOST). See docs/TESTING.md for how to start the stack this expects.
//
//   node scripts/test/e2e.mjs [gatewayUrl] [fakeModelUrl] [remotesDir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

const G = process.argv[2] || 'http://127.0.0.1:8787';
const MODEL = process.argv[3] || 'http://127.0.0.1:4599';
const REMOTES = process.argv[4] || '/tmp/wbtest/remotes';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
const results = [];
const pass = (name) => { results.push(name); console.log(`PASS ${name}`); };

async function api(method, path, body, extra = {}) {
  const res = await fetch(`${G}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workbench': '1', ...(cookie ? { Cookie: cookie } : {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const ok = async (method, path, body) => {
  const res = await api(method, path, body);
  if (res.status >= 400) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

// Collect gateway + engine events for a project
function listen(projectId) {
  const events = [];
  const req = http.get(`${G}/api/v1/projects/${projectId}/events`, { headers: { Cookie: cookie, Accept: 'text/event-stream' } }, (res) => {
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const source = /^event: (\w+)/m.exec(block)?.[1];
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (data) try { events.push({ source, ...JSON.parse(data) }); } catch { /* skip */ }
      }
    });
  });
  return { events, close: () => req.destroy() };
}

async function waitFor(fn, timeoutMs = 120_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function scenario(calls, answer) {
  await fetch(`${MODEL}/__scenario`, { method: 'POST', body: JSON.stringify({ calls, answer }) });
}
const modelLog = async () => (await fetch(`${MODEL}/__log`)).json();

async function runAndWait(projectId, stream, body) {
  const { run } = await ok('POST', `/api/v1/projects/${projectId}/runs`, body);
  const finished = await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === run.id), 180_000, `run ${run.id}`);
  return finished.data.run;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function main() {
  // Auth boundary
  assert.equal((await api('GET', '/api/v1/system/status')).status, 401);
  assert.equal((await api('POST', '/api/v1/auth/login', { passphrase: 'wrong passphrase here' })).status, 401);
  await ok('POST', '/api/v1/auth/login', { passphrase: PASS });
  const status = await ok('GET', '/api/v1/system/status');
  assert.equal(status.engine.ok, true);
  assert.equal(status.engine.patchLevel, 'workbench-5');
  pass('auth required, wrong passphrase refused, engine patch level verified');

  // Import
  const { jobId } = await ok('POST', '/api/v1/github/import', { fullName: 'kenneth/demo-app' });
  const job = await waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${jobId}`); return j.status !== 'running' && j; }, 120_000, 'import');
  assert.equal(job.status, 'succeeded', job.error);
  const project = job.result;
  const P = project.id;
  const dir = `${status.engine.projectsDir}/${P}`;
  assert.equal(project.profile.framework, 'Vite');
  assert.equal(project.profile.packageManager, 'npm');
  assert.ok(project.profile.supabase?.migrations.length === 1);
  assert.match(git(dir, 'branch', '--show-current'), /^wb\//);
  assert.equal(git(dir, 'config', '--get', 'workbench.imported'), 'true');
  assert.equal(git(dir, 'log', '--oneline').split('\n').length, 1, 'history preserved');
  pass(`import: cloned with history, working branch ${git(dir, 'branch', '--show-current')}, Vite/npm/Supabase detected`);

  const stream = listen(P);
  await new Promise((r) => setTimeout(r, 800));
  const appBefore = fs.readFileSync(`${dir}/src/App.tsx`, 'utf8');

  // Plan run: the model tries to edit; nothing changes
  await scenario([
    { tool: 'Read', input: { file_path: `${dir}/src/App.tsx` } },
    { tool: 'Edit', input: { file_path: `${dir}/src/App.tsx`, old_string: 'Get started', new_string: 'HACKED' } },
  ], 'Implementation plan:\n1. Change the heading in src/App.tsx\n2. Add a Greeting component');
  const plan = await runAndWait(P, stream, { prompt: 'Plan a friendlier heading', mode: 'plan', agent: 'claude', model: 'sonnet', effort: 'high' });
  assert.equal(plan.status, 'succeeded', JSON.stringify(plan.errors));
  assert.equal(plan.planVerified, true);
  assert.deepEqual(plan.changedFiles, []);
  assert.equal(fs.readFileSync(`${dir}/src/App.tsx`, 'utf8'), appBefore);
  const planLog = await modelLog();
  assert.ok(planLog.some((entry) => entry.is_error && /Plan mode/i.test(entry.tool_result)), JSON.stringify(planLog));
  pass('plan run: edit attempt refused, plan verified, no files changed');

  // Build run: real edits through Claude Code, checkpoint commit, diagnostics
  await scenario([
    { tool: 'Read', input: { file_path: `${dir}/src/App.tsx` } },
    { tool: 'Edit', input: { file_path: `${dir}/src/App.tsx`, old_string: '<h1>Get started</h1>', new_string: '<h1>Hello from the workbench</h1>' } },
    { tool: 'Write', input: { file_path: `${dir}/src/Greeting.tsx`, content: "export function Greeting({ name }: { name: string }) {\n  return <p className=\"greeting\">Hi {name}</p>\n}\n" } },
  ], 'Changed the heading and added a Greeting component.');
  const build = await runAndWait(P, stream, { prompt: 'Make the heading friendlier and add a Greeting component', mode: 'build', agent: 'claude', model: 'sonnet', effort: 'medium' });
  assert.equal(build.status, 'succeeded', JSON.stringify(build.errors));
  assert.ok(build.checkpoint, 'checkpoint sha recorded');
  assert.deepEqual([...build.changedFiles].sort(), ['src/App.tsx', 'src/Greeting.tsx']);
  assert.match(fs.readFileSync(`${dir}/src/App.tsx`, 'utf8'), /Hello from the workbench/);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), build.checkpoint);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(`${dir}/.gitignore`, 'utf8'), git(dir, 'show', 'main:.gitignore') + '\n');
  pass(`build run: 2 files changed, checkpoint ${build.checkpoint.slice(0, 7)} on the working branch, .gitignore untouched`);

  const diag = await waitFor(() => stream.events.find((e) => e.type === 'diagnostics.finished' && e.data?.runId === build.id), 120_000, 'diagnostics');
  pass(`diagnostics after build ran (typecheck ok=${diag.data.ok}, errors=${diag.data.errorCount})`);

  // Diff against base and checkpoint history
  const diff = await ok('GET', `/api/v1/projects/${P}/git/diff?against=base`);
  assert.deepEqual(diff.files.map((f) => f.path).sort(), ['src/App.tsx', 'src/Greeting.tsx']);
  assert.match(diff.diff, /\+\s*<h1>Hello from the workbench<\/h1>/);
  const history = await ok('GET', `/api/v1/projects/${P}/checkpoints`);
  const commits = history.commits ?? history.checkpoints ?? history;
  assert.ok(JSON.stringify(commits).includes(build.checkpoint.slice(0, 7)));
  pass('diff against base and checkpoint history reflect the build');

  // Shell policy through the full stack
  await scenario([{ tool: 'Bash', input: { command: 'git push origin main --force', description: 'push' } }], 'Push was refused.');
  const pushAttempt = await runAndWait(P, stream, { prompt: 'Ship it to main', mode: 'build', agent: 'claude' });
  const denial = (await modelLog()).find((entry) => /git history/.test(entry.tool_result));
  assert.ok(denial, 'agent push denied by policy');
  assert.deepEqual(pushAttempt.changedFiles, []);
  pass('agent git push refused by the engine policy, reason returned to the model');

  // Preview through the authenticated proxy
  const started = await ok('POST', `/api/v1/projects/${P}/preview/start`);
  assert.ok(started.url, JSON.stringify(started));
  const previewUrl = started.url;
  const anon = await fetch(previewUrl);
  assert.equal(anon.status, 401);
  const page = await waitFor(async () => { const r = await fetch(previewUrl, { headers: { Cookie: cookie } }); return r.status === 200 && r; }, 120_000, 'preview page');
  const html = await page.text();
  assert.match(html, /data-workbench-bridge/);
  assert.match(html, /\/@vite\/client/);
  const bridge = await fetch(new URL('/__workbench/bridge.js', previewUrl), { headers: { Cookie: cookie } });
  assert.match(await bridge.text(), /claudable:inspector:select/);
  const appModule = await fetch(new URL('/src/App.tsx', previewUrl), { headers: { Cookie: cookie } });
  assert.equal(appModule.status, 200);
  assert.match(await appModule.text(), /Hello from the workbench/);
  const engineDirect = await fetch(`http://localhost:${started.enginePort}/`).then((r) => r.status).catch(() => 'unreachable');
  pass(`preview: ${previewUrl} needs the session (401 without), serves Vite with the bridge injected; dev server itself on loopback port ${started.enginePort} (${engineDirect})`);

  // Push in pull request mode (Send straight to main is covered by e2e-sync.mjs): approval required, phrase must match, protected branch refused, no force
  assert.equal((await ok('PUT', `/api/v1/projects/${P}/git/mode`, { mode: 'branch' })).mode, 'branch');
  assert.equal((await api('POST', `/api/v1/projects/${P}/git/push`, {})).status, 403);
  const approval = await ok('POST', `/api/v1/projects/${P}/git/push/approval`);
  assert.equal((await api('POST', `/api/v1/projects/${P}/git/push`, { approvalId: approval.approvalId, confirm: 'push something-else' })).status, 403);
  const approval2 = await ok('POST', `/api/v1/projects/${P}/git/push/approval`);
  const pushJob = await ok('POST', `/api/v1/projects/${P}/git/push`, { approvalId: approval2.approvalId, confirm: approval2.phrase });
  const pushed = await waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${pushJob.jobId}`); return j.status !== 'running' && j; }, 60_000, 'push');
  assert.equal(pushed.status, 'succeeded', pushed.error);
  const remote = `${REMOTES}/kenneth/demo-app.git`;
  const branch = git(dir, 'branch', '--show-current');
  assert.equal(git(remote, 'rev-parse', branch), git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(remote, 'log', '--oneline', 'main').split('\n').length, 1, 'main untouched on the remote');
  const reused = await api('POST', `/api/v1/projects/${P}/git/push`, { approvalId: approval2.approvalId, confirm: approval2.phrase });
  assert.equal(reused.status, 403, 'approval is single use');
  pass(`push: approval + typed phrase required, single use; ${branch} pushed; remote main untouched`);

  // Non-fast-forward: someone else pushed to the branch; workspace refuses to overwrite
  const other = fs.mkdtempSync('/tmp/wbtest/other-');
  execFileSync('git', ['clone', '-q', '--branch', branch, remote, other]);
  fs.writeFileSync(`${other}/OTHER.md`, 'from another machine\n');
  execFileSync('git', ['-C', other, 'add', 'OTHER.md']);
  execFileSync('git', ['-C', other, '-c', 'user.name=Other', '-c', 'user.email=o@example.com', 'commit', '-qm', 'Other machine']);
  execFileSync('git', ['-C', other, 'push', '-q', 'origin', branch]);
  const remoteHead = git(remote, 'rev-parse', branch);
  await scenario([{ tool: 'Write', input: { file_path: `${dir}/src/Note.ts`, content: 'export const note = 1\n' } }], 'Added a note.');
  await runAndWait(P, stream, { prompt: 'Add a note module', mode: 'build', agent: 'claude' });
  const approval3 = await ok('POST', `/api/v1/projects/${P}/git/push/approval`);
  const pushJob2 = await ok('POST', `/api/v1/projects/${P}/git/push`, { approvalId: approval3.approvalId, confirm: approval3.phrase });
  const rejected = await waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${pushJob2.jobId}`); return j.status !== 'running' && j; }, 60_000, 'push 2');
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /Nothing was overwritten/);
  assert.equal(git(remote, 'rev-parse', branch), remoteHead, 'remote branch unchanged');
  pass('push onto a branch with newer remote commits is refused; nothing overwritten');

  // Protected branch: switch the working copy to main and try
  git(dir, 'checkout', '-q', 'main');
  const onMain = await api('POST', `/api/v1/projects/${P}/git/push/approval`);
  assert.equal(onMain.status, 403);
  git(dir, 'checkout', '-q', branch);
  pass('pull request mode on main: push refused (protected)');

  // Checkpoint restore is non-destructive
  const before = git(dir, 'rev-parse', 'HEAD');
  await ok('POST', `/api/v1/projects/${P}/checkpoints/restore`, { sha: build.checkpoint });
  assert.notEqual(git(dir, 'rev-parse', 'HEAD'), before, 'restore adds a commit');
  assert.ok(git(dir, 'cat-file', '-t', before) === 'commit', 'old head still exists');
  assert.equal(fs.existsSync(`${dir}/src/Note.ts`), false);
  pass('checkpoint restore adds a forward commit and keeps history');

  // Stop a running agent
  await scenario([{ tool: 'Bash', input: { command: 'node -e "setTimeout(() => console.log(1), 40000)"', description: 'long task' } }], 'Waited.');
  const { run: longRun } = await ok('POST', `/api/v1/projects/${P}/runs`, { prompt: 'Wait a while', mode: 'build', agent: 'claude' });
  await new Promise((r) => setTimeout(r, 4000));
  await ok('POST', `/api/v1/projects/${P}/runs/stop`);
  const stopped = await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === longRun.id), 60_000, 'stopped run');
  assert.equal(stopped.data.run.status, 'stopped');
  pass('stop button ends a running agent');

  // Audit chain
  const auditLog = await ok('GET', `/api/v1/audit?projectId=${P}&limit=500`);
  assert.equal(auditLog.chain.ok, true);
  const actions = new Set(auditLog.entries.map((e) => e.action));
  for (const action of ['run.start', 'run.finish', 'approval.granted', 'approval.rejected', 'job.push', 'checkpoint.restore']) assert.ok(actions.has(action), action);
  pass(`audit: hash chain intact across ${auditLog.chain.entries} entries; runs, approvals, pushes and restores recorded`);

  await ok('POST', `/api/v1/projects/${P}/preview/stop`);
  stream.close();
  console.log(`\n${results.length} checks passed`);
}

main().then(() => process.exit(0), (error) => { console.error('FAIL', error); process.exit(1); });

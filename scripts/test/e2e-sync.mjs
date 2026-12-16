#!/usr/bin/env node
// GitHub sync, end to end: Get latest and Send straight to main, with Lovable stood in for by a
// second clone that pushes to the same remote. Real gateway, engine, Claude Code and git; the
// model is scripted (fake-model.mjs) and GitHub is a local bare repository (WORKBENCH_GIT_HOST).
//
//   node scripts/test/e2e-sync.mjs [gatewayUrl] [fakeModelUrl] [remotesDir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

const G = process.argv[2] || 'http://127.0.0.1:8787';
const MODEL = process.argv[3] || 'http://127.0.0.1:4599';
const REMOTES = process.argv[4] || '/tmp/wbtest/remotes';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
let passed = 0;
const pass = (name) => { passed += 1; console.log(`PASS ${name}`); };

async function api(method, path, body) {
  const res = await fetch(`${G}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workbench': '1', ...(cookie ? { Cookie: cookie } : {}) },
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
async function waitFor(fn, timeoutMs = 120_000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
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
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (data) try { events.push(JSON.parse(data)); } catch { /* skip */ }
      }
    });
  });
  return { events, close: () => req.destroy() };
}
const scenario = (calls, answer) => fetch(`${MODEL}/__scenario`, { method: 'POST', body: JSON.stringify({ calls, answer }) });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const job = async (jobId) => waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${jobId}`); return j.status !== 'running' && j; }, 120_000, `job ${jobId}`);

async function main() {
  await ok('POST', '/api/v1/auth/login', { passphrase: PASS });
  const system = await ok('GET', '/api/v1/system/status');

  // A fresh "GitHub" repository for this run, and a second clone standing in for Lovable
  const name = `sync-${Date.now().toString(36)}`;
  const remote = `${REMOTES}/kenneth/${name}.git`;
  execFileSync('git', ['clone', '-q', '--bare', '--single-branch', '--branch', 'main', `${REMOTES}/kenneth/demo-app.git`, remote]);
  const lov = fs.mkdtempSync('/tmp/wbtest/lovable-');
  execFileSync('git', ['clone', '-q', remote, lov]);
  git(lov, 'config', 'user.name', 'Lovable');
  git(lov, 'config', 'user.email', 'lovable@example.com');
  const lovable = (file, content, message) => {
    git(lov, 'pull', '-q', '--ff-only', 'origin', 'main');
    fs.mkdirSync(`${lov}/${file}`.replace(/\/[^/]+$/, ''), { recursive: true });
    fs.writeFileSync(`${lov}/${file}`, content);
    git(lov, 'add', '-A');
    git(lov, 'commit', '-qm', message);
    git(lov, 'push', '-q', 'origin', 'main');
    return git(lov, 'rev-parse', 'HEAD');
  };

  const { jobId } = await ok('POST', '/api/v1/github/import', { fullName: `kenneth/${name}` });
  const imported = await job(jobId);
  assert.equal(imported.status, 'succeeded', imported.error);
  const P = imported.result.id;
  const dir = `${system.engine.projectsDir}/${P}`;
  // Type-check repairs would start extra runs between steps; this suite is about git
  await ok('PATCH', `/api/v1/projects/${P}`, { autoRepair: 0 });
  git(dir, 'config', 'user.name', 'Workspace');
  git(dir, 'config', 'user.email', 'workspace@example.com');
  const commitHere = (file, content, message) => {
    fs.mkdirSync(`${dir}/${file}`.replace(/\/[^/]+$/, ''), { recursive: true });
    fs.writeFileSync(`${dir}/${file}`, content);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', message);
  };
  const send = async () => {
    const approval = await api('POST', `/api/v1/projects/${P}/git/push/approval`);
    if (approval.status >= 400) return { status: 'refused', errorCode: approval.body.code, error: approval.body.error };
    assert.equal(approval.body.phrase, 'push');
    const started = await ok('POST', `/api/v1/projects/${P}/git/push`, { approvalId: approval.body.approvalId, confirm: 'Push' });
    return job(started.jobId);
  };
  const remoteMain = () => git(remote, 'rev-parse', 'main');

  let status = await ok('GET', `/api/v1/projects/${P}/git/status`);
  assert.equal(status.mode, 'base');
  assert.equal(status.merging, null);
  pass(`new GitHub projects send straight to main by default (working copy on ${status.branch})`);

  // 1. Lovable changes main; opening the project brings it in by itself
  lovable('src/fromLovable.ts', 'export const fromLovable = 1\n', 'Lovable: add fromLovable');
  status = await ok('POST', `/api/v1/projects/${P}/git/fetch`);
  assert.equal(status.autoUpdated?.count, 1, JSON.stringify(status));
  assert.equal(status.behind, 0);
  assert.ok(fs.existsSync(`${dir}/src/fromLovable.ts`));
  pass('Lovable change on main arrives automatically when the workspace has nothing of its own');

  // 2. Both sides changed different files, plus a lockfile the preview rewrote and nobody committed
  commitHere('src/fromWorkspace.ts', 'export const fromWorkspace = 1\n', 'AI checkpoint: add fromWorkspace');
  const lov2 = lovable('src/fromLovable2.ts', 'export const fromLovable2 = 2\n', 'Lovable: add fromLovable2');
  fs.appendFileSync(`${dir}/package-lock.json`, '\n');
  status = await ok('POST', `/api/v1/projects/${P}/git/fetch`);
  assert.equal(status.autoUpdated, null, 'never automatic once the workspace has its own work');
  assert.equal(status.behind, 1);
  assert.equal(status.ahead, 1);
  assert.ok(status.uncommitted.includes('package-lock.json'), JSON.stringify(status.uncommitted));
  assert.deepEqual(status.conflicts, [], 'different files: no conflict predicted');
  const sent = await send();
  assert.equal(sent.status, 'succeeded', sent.error);
  assert.equal(git(remote, 'rev-parse', 'main'), git(dir, 'rev-parse', 'HEAD'));
  execFileSync('git', ['-C', remote, 'merge-base', '--is-ancestor', lov2, 'main']);
  const files = git(remote, 'ls-tree', '--name-only', '-r', 'main');
  assert.ok(files.includes('src/fromWorkspace.ts') && files.includes('src/fromLovable2.ts'));
  pass('Send: brings in Lovable\'s newer commit, saves the stray lockfile, pushes to main without forcing');

  // 2b. A git killed mid-way (time limit, restart during an update) leaves .git/index.lock behind.
  //     Send must clear it and go through, not show "Another git process seems to be running".
  commitHere('src/afterCrash.ts', 'export const afterCrash = 1\n', 'AI checkpoint: add afterCrash');
  fs.writeFileSync(`${dir}/src/unsaved.ts`, 'export const unsaved = 1\n');
  fs.writeFileSync(`${dir}/.git/index.lock`, '');
  const afterCrash = await send();
  assert.equal(afterCrash.status, 'succeeded', afterCrash.error);
  assert.ok(!fs.existsSync(`${dir}/.git/index.lock`));
  assert.ok(git(remote, 'ls-tree', '--name-only', '-r', 'main').includes('src/unsaved.ts'));
  pass('Send after a git was killed mid-way: the leftover lock is cleared and everything is sent');

  // 3. Lockfile changed on both sides: GitHub's copy is used, nothing to decide
  commitHere('package-lock.json', '{"lockfileVersion":3,"workspace":true}\n', 'AI checkpoint: lockfile');
  lovable('package-lock.json', '{"lockfileVersion":3,"lovable":true}\n', 'Lovable: lockfile');
  const pulled = await job((await ok('POST', `/api/v1/projects/${P}/git/pull`)).jobId);
  assert.equal(pulled.status, 'succeeded', pulled.error);
  assert.deepEqual(pulled.result.lockfilesTakenFromGitHub, ['package-lock.json']);
  assert.match(fs.readFileSync(`${dir}/package-lock.json`, 'utf8'), /lovable/);
  pass('Get latest: a lockfile changed on both sides takes GitHub\'s copy automatically');

  // 4. A real conflict: nothing changes, nothing is sent, the files are named
  assert.equal((await send()).status, 'succeeded');
  const app = fs.readFileSync(`${dir}/src/App.tsx`, 'utf8');
  assert.match(app, /<h1>Get started<\/h1>/);
  commitHere('src/App.tsx', app.replace('<h1>Get started</h1>', '<h1>Workspace heading</h1>'), 'AI checkpoint: heading');
  lovable('src/App.tsx', app.replace('<h1>Get started</h1>', '<h1>Lovable heading</h1>'), 'Lovable: heading');
  const predicted = await ok('POST', `/api/v1/projects/${P}/git/fetch`);
  assert.deepEqual(predicted.conflicts, ['src/App.tsx'], 'conflict predicted before anything is touched');
  const headBefore = git(dir, 'rev-parse', 'HEAD');
  const remoteBefore = remoteMain();
  const conflict = await job((await ok('POST', `/api/v1/projects/${P}/git/pull`)).jobId);
  assert.equal(conflict.status, 'failed');
  assert.equal(conflict.errorCode, 'merge_conflict');
  assert.deepEqual(conflict.errorDetails.files, ['src/App.tsx']);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), headBefore);
  assert.equal((await ok('GET', `/api/v1/projects/${P}/git/status`)).merging, null);
  const conflictSend = await send();
  assert.equal(conflictSend.errorCode, 'merge_conflict');
  assert.equal(remoteMain(), remoteBefore);
  pass('conflict on the same lines: predicted up front, workspace untouched, nothing sent, the file is named');

  // 5. Combine with the agent: the run edits the marked file and its checkpoint finishes the merge
  const stream = listen(P);
  await new Promise((r) => setTimeout(r, 600));
  await scenario([
    { tool: 'Read', input: { file_path: `${dir}/src/App.tsx` } },
    { tool: 'Write', input: { file_path: `${dir}/src/App.tsx`, content: app.replace('<h1>Get started</h1>', '<h1>Lovable heading</h1>\n      <h2>Workspace heading</h2>') } },
  ], 'Kept Lovable\'s heading and added the workspace heading under it.');
  const combine = await ok('POST', `/api/v1/projects/${P}/git/combine`);
  assert.deepEqual(combine.files, ['src/App.tsx']);
  assert.ok(combine.run?.id);
  assert.deepEqual((await ok('GET', `/api/v1/projects/${P}/git/status`)).merging, ['src/App.tsx']);
  const finished = await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === combine.run.id), 180_000, 'combine run');
  assert.equal(finished.data.run.status, 'succeeded', JSON.stringify(finished.data.run.errors));
  status = await ok('GET', `/api/v1/projects/${P}/git/status`);
  assert.equal(status.merging, null, 'the checkpoint concluded the merge');
  assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit');
  const combinedSend = await send();
  assert.equal(combinedSend.status, 'succeeded', combinedSend.error);
  const onGitHub = git(remote, 'show', 'main:src/App.tsx');
  assert.match(onGitHub, /Lovable heading/);
  assert.match(onGitHub, /Workspace heading/);
  assert.doesNotMatch(onGitHub, /<<<<<<<|>>>>>>>/);
  pass('combine with the agent: both headings kept, merge finished by the checkpoint, sent to main');

  // 6. If the agent leaves conflict marks, they are never sent; cancel puts everything back
  const app2 = fs.readFileSync(`${dir}/src/App.tsx`, 'utf8');
  commitHere('src/App.tsx', app2.replace('Workspace heading', 'Workspace heading two'), 'AI checkpoint: heading two');
  lovable('src/App.tsx', app2.replace('Workspace heading', 'Lovable heading two'), 'Lovable: heading two');
  await scenario([], 'I looked but did not change anything.');
  const idle = await ok('POST', `/api/v1/projects/${P}/git/combine`);
  await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === idle.run.id), 180_000, 'idle combine run');
  const remoteBefore2 = remoteMain();
  const marked = await send();
  assert.ok(['merging', 'conflict_marks'].includes(marked.errorCode), JSON.stringify(marked));
  assert.equal(remoteMain(), remoteBefore2, 'conflict marks never reach GitHub');
  pass(`conflict marks are never sent (${marked.errorCode})`);

  // 7. Use GitHub's version: start fresh from main, keeping the old work on its branch
  if ((await ok('GET', `/api/v1/projects/${P}/git/status`)).merging) {
    await ok('POST', `/api/v1/projects/${P}/git/merge/abort`);
  }
  const previousBranch = git(dir, 'branch', '--show-current');
  const fresh = await job((await ok('POST', `/api/v1/projects/${P}/git/use-github`)).jobId);
  assert.equal(fresh.status, 'succeeded', fresh.error);
  assert.notEqual(git(dir, 'branch', '--show-current'), previousBranch);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), remoteMain());
  assert.ok(git(dir, 'branch', '--list', previousBranch).includes(previousBranch), 'old work kept');
  pass('use GitHub\'s version: workspace matches main, earlier work kept on its own branch');

  // 8. GitHub refuses direct pushes to main (branch protection): explained, nothing changed
  commitHere('src/afterFresh.ts', 'export const afterFresh = 1\n', 'AI checkpoint: afterFresh');
  fs.writeFileSync(`${remote}/hooks/pre-receive`, '#!/bin/sh\necho "remote: error: GH006: Protected branch update failed for refs/heads/main." >&2\nexit 1\n', { mode: 0o755 });
  const protectedSend = await send();
  fs.rmSync(`${remote}/hooks/pre-receive`);
  assert.equal(protectedSend.errorCode, 'base_protected', JSON.stringify(protectedSend));
  assert.match(protectedSend.error, /Pull request/);
  pass('branch protection on main is explained with the way forward');

  // 8b. A token that can't write to the repository: said plainly, nothing sent, no retry loop
  fs.writeFileSync(`${remote}/hooks/pre-receive`, '#!/bin/sh\necho "remote: Permission to kenneth/repo.git denied to someone-else." >&2\nexit 1\n', { mode: 0o755 });
  const deniedSend = await send();
  fs.rmSync(`${remote}/hooks/pre-receive`);
  assert.equal(deniedSend.errorCode, 'push_denied', JSON.stringify(deniedSend));
  assert.match(deniedSend.error, /Contents: Read and write/);
  pass('a token without write access is named as the problem, with the fix');

  // 9. Pull request mode still works the old way, and switching back is one call
  status = await ok('PUT', `/api/v1/projects/${P}/git/mode`, { mode: 'branch' });
  assert.equal(status.mode, 'branch');
  const prSend = await send();
  assert.equal(prSend.status, 'succeeded', prSend.error);
  assert.equal(prSend.result.mode, 'branch');
  assert.equal(git(remote, 'rev-parse', prSend.result.branch), git(dir, 'rev-parse', 'HEAD'));
  assert.notEqual(remoteMain(), git(dir, 'rev-parse', 'HEAD'), 'main untouched in pull request mode');
  status = await ok('PUT', `/api/v1/projects/${P}/git/mode`, { mode: 'base' });
  assert.equal(status.mode, 'base');
  assert.equal((await send()).status, 'succeeded');
  assert.equal(remoteMain(), git(dir, 'rev-parse', 'HEAD'));
  pass('pull request mode pushes a working branch only; switching back sends to main again');

  // 10. Building while the working copy sits on main moves to a working branch instead of refusing
  git(dir, 'checkout', '-q', '-B', 'main', 'origin/main');
  await scenario([{ tool: 'Write', input: { file_path: `${dir}/src/onMain.ts`, content: 'export const onMain = 1\n' } }], 'Added onMain.');
  const { run } = await ok('POST', `/api/v1/projects/${P}/runs`, { prompt: 'Add onMain', mode: 'build', agent: 'claude' });
  await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === run.id), 180_000, 'build on main');
  assert.match(git(dir, 'branch', '--show-current'), /^wb\//);
  assert.equal(git(dir, 'rev-parse', 'main'), remoteMain(), 'local main itself never gets agent commits');
  pass('build on main starts a working branch automatically');

  // 11. Coming back from Lovable without opening Ship first: the next run starts from Lovable's edit
  assert.equal((await send()).status, 'succeeded');
  const fromLovable3 = lovable('src/beforeRun.ts', 'export const beforeRun = 1\n', 'Lovable: add beforeRun');
  await scenario([{ tool: 'Write', input: { file_path: `${dir}/src/afterCatchUp.ts`, content: 'export const afterCatchUp = 1\n' } }], 'Added afterCatchUp.');
  const catchUp = await ok('POST', `/api/v1/projects/${P}/runs`, { prompt: 'Add afterCatchUp', mode: 'build', agent: 'claude' });
  const caughtUpNotice = await waitFor(() => stream.events.find((e) => e.type === 'run.notice' && e.data?.runId === catchUp.run.id), 30_000, 'catch-up notice');
  assert.match(caughtUpNotice.data.text, /Brought in 1 new change from GitHub first/);
  assert.equal(caughtUpNotice.data.refreshGit, true);
  assert.equal(catchUp.run.headBefore, fromLovable3, 'the agent started on Lovable\'s commit');
  await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === catchUp.run.id), 180_000, 'catch-up run');
  const fastSend = await send();
  assert.equal(fastSend.status, 'succeeded', fastSend.error);
  assert.equal(fastSend.result.merged, 0, 'nothing left to combine when sending');
  assert.ok(git(remote, 'ls-tree', '--name-only', '-r', 'main').includes('src/afterCatchUp.ts'));
  pass('a run catches up with GitHub first: Lovable\'s edit is in before the agent starts, Send is a plain fast-forward');

  // 12. Unsent work here plus a Lovable edit to other files: combined before the run, nothing to decide
  commitHere('src/hereFirst.ts', 'export const hereFirst = 1\n', 'AI checkpoint: hereFirst');
  const fromLovable4 = lovable('src/lovableFirst.ts', 'export const lovableFirst = 1\n', 'Lovable: lovableFirst');
  await scenario([{ tool: 'Write', input: { file_path: `${dir}/src/duringRun.ts`, content: 'export const duringRun = 1\n' } }], 'Added duringRun.');
  const combinedRun = await ok('POST', `/api/v1/projects/${P}/runs`, { prompt: 'Add duringRun', mode: 'build', agent: 'claude' });
  const combinedNotice = await waitFor(() => stream.events.find((e) => e.type === 'run.notice' && e.data?.runId === combinedRun.run.id), 30_000, 'combine notice');
  assert.match(combinedNotice.data.text, /Combined 1 new change from GitHub with your work first/);
  await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === combinedRun.run.id), 180_000, 'combined run');
  execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', fromLovable4, 'HEAD']);
  const combinedFiles = await send();
  assert.equal(combinedFiles.status, 'succeeded', combinedFiles.error);
  assert.equal(combinedFiles.result.merged, 0);
  const onMain = git(remote, 'ls-tree', '--name-only', '-r', 'main');
  assert.ok(['src/hereFirst.ts', 'src/lovableFirst.ts', 'src/duringRun.ts'].every((file) => onMain.includes(file)));
  pass('unsent work and a Lovable edit to other files are combined before the run, then sent without a second merge');

  // 13. Overlapping edits: the run still goes ahead, nothing is merged, Ship shows the conflict
  const app3 = fs.readFileSync(`${dir}/src/App.tsx`, 'utf8');
  commitHere('src/App.tsx', `${app3}\n// workspace line\n`, 'AI checkpoint: workspace line');
  lovable('src/App.tsx', `${app3}\n// lovable line\n`, 'Lovable: lovable line');
  const before13 = git(dir, 'rev-parse', 'HEAD');
  await scenario([], 'Nothing to change.');
  const overlapRun = await ok('POST', `/api/v1/projects/${P}/runs`, { prompt: 'Look around', mode: 'plan', agent: 'claude' });
  const overlapNotice = await waitFor(() => stream.events.find((e) => e.type === 'run.notice' && e.data?.runId === overlapRun.run.id), 30_000, 'overlap notice');
  assert.match(overlapNotice.data.text, /overlap work here \(src\/App\.tsx\)/);
  assert.equal(overlapRun.run.headBefore, before13, 'nothing merged when files overlap');
  await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === overlapRun.run.id), 180_000, 'overlap run');
  assert.deepEqual((await ok('POST', `/api/v1/projects/${P}/git/fetch`)).conflicts, ['src/App.tsx']);
  pass('overlapping edits are left for the Ship screen: the run goes ahead and nothing is merged behind your back');

  stream.close();
  console.log(`\n${passed} sync checks passed`);
}

main().catch((error) => {
  console.error(`FAIL ${error.stack || error}`);
  process.exit(1);
});

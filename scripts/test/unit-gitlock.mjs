#!/usr/bin/env node
// Git lock files: a lock left behind by an interrupted git never blocks the person, a lock held by
// a git that is really running is waited for and never removed, and many git jobs at once don't collide.
//   node scripts/test/unit-gitlock.mjs   (after building the gateway)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.WORKBENCH_DATA_DIR ||= '/tmp/wbtest/unit-gitlock';
process.env.WORKBENCH_GIT_LOCK_WAIT_MS = '2500';
const { git, gitOk } = await import('../../gateway/dist/src/git.js');
const { sweepProjects, gitActivityIn } = await import('../../gateway/dist/src/gitlock.js');

const pass = (name) => console.log(`PASS ${name}`);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gitlock-'));
const repo = path.join(base, 'proj1');
fs.mkdirSync(repo);
const sh = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
sh('init', '-q', '-b', 'main');
sh('config', 'user.name', 'Test');
sh('config', 'user.email', 'test@example.com');
fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
sh('add', '-A');
sh('commit', '-qm', 'first');
const lock = path.join(repo, '.git', 'index.lock');

// 1. The screenshot: a lock left behind by a git that was killed. Nothing is running, so Send works.
fs.writeFileSync(lock, '');
fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
assert.equal(gitActivityIn(repo), 'none');
await gitOk(repo, ['add', '-A']);
await gitOk(repo, ['commit', '-qm', 'second']);
assert.ok(!fs.existsSync(lock), 'stale lock removed');
assert.match(sh('log', '--oneline'), /second/);
pass('a lock left by an interrupted git is cleared and the change goes through');

// 2. A git that really is running in the project: its lock is never removed, the command waits,
//    and after the wait the message is plain words
const holder = spawn('git', ['hash-object', '--stdin'], { cwd: repo, stdio: ['pipe', 'ignore', 'ignore'] });
await new Promise((resolve) => setTimeout(resolve, 300));
assert.equal(gitActivityIn(repo), 'running');
fs.writeFileSync(lock, '');
fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
const started = Date.now();
await assert.rejects(gitOk(repo, ['add', '-A']), (error) => {
  assert.equal(error.code, 'git_busy');
  assert.match(error.message, /^Git is busy in this project/);
  assert.ok(!/Another git process/.test(error.message), 'no raw git text');
  return true;
});
assert.ok(Date.now() - started >= 2000, 'it waited before giving up');
assert.ok(fs.existsSync(lock), 'a lock held by a running git is left alone');
pass('a lock held by a git that is running is waited for, never removed, and explained plainly');

// 3. The other git finishes (and its lock goes): the waiting command then succeeds on its own
const late = gitOk(repo, ['add', '-A']);
setTimeout(() => { fs.rmSync(lock, { force: true }); holder.stdin.end(); }, 600);
await late;
assert.match(sh('status', '--porcelain'), /A {2}c\.txt/);
pass('a command waiting on a running git goes through as soon as it finishes');

// 4. Many git jobs at once in one project: none trips over another's lock
const jobs = [];
for (let i = 0; i < 12; i++) {
  fs.writeFileSync(path.join(repo, `f${i}.txt`), `${i}\n`);
  jobs.push(git(repo, ['add', '--', `f${i}.txt`]));
  jobs.push(git(repo, ['status', '--porcelain']));
}
const results = await Promise.all(jobs);
assert.deepEqual(results.filter((r) => r.code !== 0).map((r) => r.stderr), []);
await gitOk(repo, ['commit', '-qm', 'many']);
assert.equal(sh('status', '--porcelain').trim(), '');
pass('24 git jobs at once in one project, no lock errors');

// 5. Startup sweep: locks left in every project by a restart are cleared; a nested repo/ too
const nested = path.join(base, 'proj2', 'repo');
fs.mkdirSync(nested, { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: nested });
fs.writeFileSync(lock, '');
fs.writeFileSync(path.join(nested, '.git', 'index.lock'), '');
fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main.lock'), '');
fs.writeFileSync(path.join(repo, '.git', 'HEAD.lock'), '');
assert.equal(sweepProjects(base), 4);
assert.ok(!fs.existsSync(lock) && !fs.existsSync(path.join(nested, '.git', 'index.lock')));
assert.equal(sweepProjects(base), 0);
assert.equal(sweepProjects('/nonexistent/projects'), 0);
pass('startup sweep clears locks left in every project, including refs and nested repos');

fs.rmSync(base, { recursive: true, force: true });
console.log('5 checks passed');

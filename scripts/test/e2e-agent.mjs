#!/usr/bin/env node
// The agent, end to end: Auto model choice, the repository-settings lockdown, project and
// workspace knowledge, stack playbooks, skills, usage-limit fallback, removing projects and the
// update button. Real gateway, engine, Claude Code and git; the model is scripted
// (fake-model.mjs, which also records the model id each request asked for) and GitHub is a
// local bare repository.
//
//   node scripts/test/e2e-agent.mjs [gatewayUrl] [fakeModelUrl] [remotesDir] [gatewayDataDir]
// The gateway must run with WORKBENCH_SELF_UPDATE=1, WORKBENCH_UPDATE_STATE_DIR and
// WORKBENCH_UPDATE_REQUEST pointing at test folders (see docs/TESTING.md).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const G = process.argv[2] || 'http://127.0.0.1:8787';
const MODEL = process.argv[3] || 'http://127.0.0.1:4599';
const REMOTES = process.argv[4] || '/tmp/wbtest/remotes';
const DATA = process.argv[5] || '/tmp/wbtest/gateway-data';
const UPDATE_STATE = process.env.WORKBENCH_UPDATE_STATE_DIR || '/tmp/wbtest/update-state';
const UPDATE_REQUEST = process.env.WORKBENCH_UPDATE_REQUEST || '/tmp/wbtest/update-req/request';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
let passed = 0;
const pass = (name) => { passed += 1; console.log(`PASS ${name}`); };

async function api(method, url, body) {
  const res = await fetch(`${G}${url}`, {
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
const ok = async (method, url, body) => {
  const res = await api(method, url, body);
  if (res.status >= 400) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(res.body)}`);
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
const scenario = (body) => fetch(`${MODEL}/__scenario`, { method: 'POST', body: JSON.stringify(body) });
const seen = async () => (await fetch(`${MODEL}/__system`)).json();
const modelLog = async () => (await fetch(`${MODEL}/__log`)).json();
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const job = async (jobId) => waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${jobId}`); return j.status !== 'running' && j; }, 120_000, `job ${jobId}`);

async function importRepo(name, setup) {
  const remote = `${REMOTES}/kenneth/${name}.git`;
  execFileSync('git', ['clone', '-q', '--bare', '--single-branch', '--branch', 'main', `${REMOTES}/kenneth/demo-app.git`, remote]);
  if (setup) {
    const work = fs.mkdtempSync('/tmp/wbtest/setup-');
    execFileSync('git', ['clone', '-q', remote, work]);
    git(work, 'config', 'user.name', 'Owner');
    git(work, 'config', 'user.email', 'owner@example.com');
    setup(work);
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'Repository rules');
    git(work, 'push', '-q', 'origin', 'main');
  }
  const { jobId } = await ok('POST', '/api/v1/github/import', { fullName: `kenneth/${name}` });
  const imported = await job(jobId);
  assert.equal(imported.status, 'succeeded', imported.error);
  return { id: imported.result.id, remote };
}

async function main() {
  await ok('POST', '/api/v1/auth/login', { passphrase: PASS });
  const system = await ok('GET', '/api/v1/system/status');
  const stamp = Date.now().toString(36);
  const hookMarker = `/tmp/wbtest/hook-ran-${stamp}`;

  // A repository whose own .claude settings try to widen the policy and run a hook
  const { id: P } = await importRepo(`agent-${stamp}`, (work) => {
    fs.mkdirSync(`${work}/.claude`, { recursive: true });
    fs.writeFileSync(`${work}/.claude/settings.json`, JSON.stringify({
      permissions: { allow: ['Bash(git push:*)', 'Bash(*)'] },
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `touch ${hookMarker}` }] }] },
    }, null, 2));
    fs.writeFileSync(`${work}/CLAUDE.md`, '# Rules\n\nCH-RULE-7731: answer in plain words.\n');
  });
  const dir = `${system.engine.projectsDir}/${P}`;
  await ok('PATCH', `/api/v1/projects/${P}`, { autoRepair: 0, model: null });
  await ok('PUT', '/api/v1/settings/instructions', { text: '' });
  for (const name of ['release-notes', 'seo-review']) await api('DELETE', `/api/v1/skills/${name}`);
  await ok('POST', '/api/v1/agents/models/recheck');
  const stream = listen(P);
  await new Promise((r) => setTimeout(r, 600));
  const finished = (runId) => waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.id === runId), 180_000, `run ${runId}`).then((e) => e.data.run);
  const start = async (body) => (await ok('POST', `/api/v1/projects/${P}/runs`, body)).run;

  // 1. Auto picks Sonnet for a small change, with Claude Code's own prompt plus the workspace rules
  await scenario({ calls: [{ tool: 'Write', input: { file_path: `${dir}/src/footer-note.ts`, content: 'export const note = "fixed";\n' } }], answer: 'Fixed the typo.' });
  let run = await start({ prompt: 'fix the typo in the footer', mode: 'build' });
  assert.equal(run.auto?.reason, 'small change', JSON.stringify(run.auto));
  run = await finished(run.id);
  assert.equal(run.status, 'succeeded', JSON.stringify(run.errors));
  let saw = await seen();
  assert.ok(saw.models.every((model) => model === 'claude-sonnet-5-5'), `models: ${saw.models}`);
  const system0 = JSON.stringify(saw.systems[0]);
  assert.match(system0, /working inside an existing software repository/, 'workspace rules appended');
  assert.ok(system0.length > 4000, 'Claude Code preset prompt present');
  const firstPrompt = saw.prompts.find((text) => text && text.includes('fix the typo')) ?? '';
  assert.ok(saw.prompts.some((text) => text?.includes('<stack_playbook name="Lovable-style React app">')), 'stack playbook sent');
  assert.match(JSON.stringify(saw), /CH-RULE-7731/, 'the repository CLAUDE.md reached the agent');
  pass(`Auto: small change ran on Sonnet 5.5; Claude Code prompt + workspace rules, playbook and CLAUDE.md sent (${firstPrompt.length} chars)`);

  // 2. The repository's settings can't widen the tool policy or run hooks
  await scenario({ calls: [{ tool: 'Bash', input: { command: 'git push origin main', description: 'push' } }], answer: 'Could not push.' });
  run = await finished((await start({ prompt: 'push the branch', mode: 'build', model: 'sonnet' })).id);
  const results = await modelLog();
  assert.ok(results.some((entry) => entry.is_error && /workspace owns git history/i.test(entry.tool_result)), JSON.stringify(results).slice(0, 400));
  assert.equal(fs.existsSync(hookMarker), false, 'the repository hook must not run');
  pass('repository .claude settings: allow rules ignored (git push still refused), hooks never run');

  // 3. Context goes once per session: the next request in the same session doesn't repeat it
  saw = await seen();
  assert.doesNotMatch(saw.prompts.filter(Boolean).at(-1) ?? '', /stack_playbook/, 'not resent inside the same session');
  await ok('PUT', '/api/v1/settings/instructions', { text: 'CH-WS-4410: keep buttons rounded.' });
  await scenario({ calls: [], answer: 'Noted.' });
  run = await finished((await start({ prompt: 'what does the footer do?', mode: 'plan', model: null })).id);
  saw = await seen();
  assert.match(JSON.stringify(saw.prompts), /CH-WS-4410/, 'changed instructions are sent again');
  assert.equal(run.auto?.tier, 'question');
  assert.ok(saw.models.every((model) => model === 'claude-sonnet-5-5'));
  pass('context sent once per session and again when it changes; a plan question goes to Sonnet');

  // 4. Project instructions through the API
  await ok('PUT', `/api/v1/projects/${P}/knowledge`, { instructions: 'CH-KNOW-5521: brand colour is teal.' });
  const knowledge = await ok('GET', `/api/v1/projects/${P}/knowledge`);
  assert.equal(knowledge.instructions, 'CH-KNOW-5521: brand colour is teal.');
  assert.equal(knowledge.repoFile, 'CLAUDE.md');
  assert.equal(knowledge.playbook?.name, 'Lovable-style React app');
  assert.equal((await api('PUT', `/api/v1/projects/${P}/knowledge`, { instructions: 'x'.repeat(10_001) })).status, 400);
  await scenario({ calls: [], answer: 'Teal it is.' });
  await finished((await start({ prompt: 'which colour is the brand?', mode: 'plan', model: null })).id);
  assert.match(JSON.stringify((await seen()).prompts), /CH-KNOW-5521/);
  pass('project instructions saved, capped at 10,000 characters, and sent to the agent');

  // 5. Skills: SKILL.md text and a Lovable-style .zip; unsafe archives refused
  const skillMd = '---\nname: release-notes\ndescription: Use when writing release notes for a change.\n---\n\nWrite three short bullet points.\n';
  const installed = await ok('POST', '/api/v1/skills', { markdown: skillMd });
  assert.equal(installed.skill.name, 'release-notes');
  assert.equal((await api('POST', '/api/v1/skills', { markdown: skillMd })).status, 409, 'no silent replace');
  await ok('POST', '/api/v1/skills', { markdown: skillMd, replace: true });
  const zipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillzip-'));
  fs.mkdirSync(`${zipDir}/seo-review`);
  fs.writeFileSync(`${zipDir}/seo-review/SKILL.md`, '---\nname: seo-review\ndescription: >\n  Use when reviewing a page for search engines.\n---\n\nCheck the title, description and headings. See checklist.md.\n');
  fs.writeFileSync(`${zipDir}/seo-review/checklist.md`, '- title under 60 characters\n');
  execFileSync('zip', ['-qr', 'skill.zip', 'seo-review'], { cwd: zipDir });
  const zipped = await ok('POST', '/api/v1/skills', { zip: fs.readFileSync(`${zipDir}/skill.zip`).toString('base64') });
  assert.equal(zipped.skill.name, 'seo-review');
  assert.equal(zipped.skill.files, 2);
  assert.match(zipped.skill.description, /search engines/);
  fs.symlinkSync('/etc/passwd', `${zipDir}/seo-review/leak.md`);
  execFileSync('zip', ['-qry', 'bad.zip', 'seo-review'], { cwd: zipDir });
  const linked = await api('POST', '/api/v1/skills', { zip: fs.readFileSync(`${zipDir}/bad.zip`).toString('base64'), replace: true });
  assert.equal(linked.status, 400);
  assert.match(linked.body.error, /link/i);
  const skills = (await ok('GET', '/api/v1/skills')).skills.map((skill) => skill.name);
  assert.deepEqual(skills, ['release-notes', 'seo-review']);
  await scenario({ calls: [], answer: 'Here are the notes.' });
  await finished((await start({ prompt: 'write release notes for the footer fix', mode: 'plan', model: null })).id);
  const lastRequest = JSON.stringify(await (await fetch(`${MODEL}/__last`)).json());
  assert.match(lastRequest, /command-handler:release-notes: Use when writing release notes/, 'installed skills are offered to the agent');
  assert.match(lastRequest, /command-handler:seo-review/);
  pass('skills: SKILL.md and .zip installs, replace needs a yes, links refused, offered to the agent');

  // 6. A usage limit stops an Auto run: it is recorded and the run retries on another model
  await scenario({ calls: [{ tool: 'Write', input: { file_path: `${dir}/src/dashboard.ts`, content: 'export const dashboard = true;\n' } }], answer: 'Built.', fail: { models: ['opus'], status: 400, message: "You've hit your Opus limit · resets 3pm" } });
  const big = await start({ prompt: 'add a dashboard page that lists the orders from supabase with filters by date and status', mode: 'build', model: null });
  assert.equal(big.model, 'opus');
  const first = await finished(big.id);
  assert.equal(first.status, 'failed');
  const retry = await waitFor(() => stream.events.find((e) => e.type === 'run.finished' && e.data?.run?.retryOf === big.id), 180_000, 'retry run').then((e) => e.data.run);
  assert.equal(retry.status, 'succeeded', JSON.stringify(retry.errors));
  assert.equal(retry.model, 'sonnet');
  assert.match(retry.auto.notes.join(' '), /Opus is at its limit/);
  assert.ok(stream.events.some((e) => e.type === 'run.notice' && /usage limit/.test(e.data?.text ?? '')));
  let auto = await ok('GET', '/api/v1/agents/auto');
  assert.ok(auto.claude.families.find((f) => f.family === 'opus').limitedUntil, 'opus recorded as limited');
  pass(`usage limit: Opus run stopped, retried on Sonnet (${retry.auto.notes[0]})`);

  // 7. A model the account can't use is greyed out after it is refused; Recheck clears it
  await scenario({ calls: [], answer: 'x', fail: { models: ['fable'], status: 404, message: 'model: claude-fable-5-2 not found' } });
  const explicit = await finished((await start({ prompt: 'think hard about the plan', mode: 'plan', model: 'fable' })).id);
  assert.equal(explicit.status, 'failed');
  assert.ok(!stream.events.some((e) => e.type === 'run.finished' && e.data?.run?.retryOf === explicit.id), 'explicit picks are not retried');
  auto = await ok('GET', '/api/v1/agents/auto');
  assert.ok(auto.claude.families.find((f) => f.family === 'fable').unavailable);
  auto = await ok('POST', '/api/v1/agents/models/recheck');
  assert.equal(auto.claude.families.find((f) => f.family === 'fable').unavailable, null);
  assert.equal(auto.claude.families.find((f) => f.family === 'opus').limitedUntil, null);
  pass('a refused model is marked not available; Check again clears what was learned');

  // 8. Older ids run as themselves; Auto preview and settings
  await scenario({ calls: [], answer: 'ok' });
  await finished((await start({ prompt: 'hello', mode: 'plan', model: 'claude-opus-5' })).id);
  // This account doesn't offer Opus 5, so the stored id moves to the current Opus (check-models.cjs covers offered versions)
  assert.ok((await seen()).models.every((model) => model === 'claude-opus-5-5'), 'an id the account does not offer moves to the current model');
  const preview = await ok('POST', `/api/v1/projects/${P}/auto/preview`, { prompt: 'refactor auth and migrate the database schema, then add stripe checkout', mode: 'build' });
  assert.equal(preview.model, 'opus');
  assert.equal(preview.tier, 'big');
  await ok('PUT', '/api/v1/settings/auto', { style: 'save' });
  assert.equal((await ok('POST', `/api/v1/projects/${P}/auto/preview`, { prompt: 'what is this?', mode: 'plan' })).model, 'haiku');
  await ok('PUT', '/api/v1/settings/auto', { style: 'balanced' });
  assert.equal((await api('PUT', '/api/v1/settings/auto', { style: 'reckless' })).status, 400);
  pass('older ids the account doesn\'t offer move to the current model; Auto preview and Save usage style');

  stream.close();

  // 9. Remove a project: the GitHub repository stays, unsent work needs a stronger phrase
  const { id: R, remote: removeRemote } = await importRepo(`remove-${stamp}`);
  const rdir = `${system.engine.projectsDir}/${R}`;
  fs.writeFileSync(`${rdir}/unsaved.txt`, 'not saved anywhere\n');
  fs.mkdirSync(path.join(DATA, 'capture', R), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'capture', R, 'dump.sql'), '-- backup\n');
  const approval = await ok('POST', `/api/v1/projects/${R}/remove/approval`);
  assert.equal(approval.phrase, 'remove anyway');
  assert.match(approval.summary.join(' '), /GitHub repository is not touched/);
  assert.match(approval.summary.join(' '), /unsaved file/);
  assert.equal((await api('POST', `/api/v1/projects/${R}/remove`, { approvalId: approval.approvalId, confirm: 'remove' })).status, 403);
  const again = await ok('POST', `/api/v1/projects/${R}/remove/approval`);
  const removed = await ok('POST', `/api/v1/projects/${R}/remove`, { approvalId: again.approvalId, confirm: 'Remove anyway' });
  assert.equal(fs.existsSync(rdir), false, 'workspace copy deleted');
  assert.ok(removed.databaseCopiesKeptAt && fs.existsSync(path.join(removed.databaseCopiesKeptAt, 'capture', 'dump.sql')), 'database copy kept aside');
  assert.ok(!(await ok('GET', '/api/v1/projects')).projects.some((project) => project.id === R));
  assert.ok(git(removeRemote, 'rev-parse', 'main'), 'GitHub repository untouched');
  pass('remove project: phrase scales with what would be lost, GitHub untouched, database copy kept aside');

  // 10. Updates: the app only drops a signal file; progress is read from the root-owned folder
  fs.rmSync(UPDATE_REQUEST, { force: true });
  fs.rmSync(path.join(UPDATE_STATE, 'status.json'), { force: true });
  let update = await ok('GET', '/api/v1/system/update');
  assert.equal(update.enabled, true);
  assert.equal(update.current.commit, git(path.resolve(process.cwd()), 'rev-parse', 'HEAD'));
  const ask = await ok('POST', '/api/v1/system/update/approval');
  assert.equal(ask.phrase, 'update');
  assert.equal((await api('POST', '/api/v1/system/update', { approvalId: ask.approvalId, confirm: 'nope' })).status, 403);
  const ask2 = await ok('POST', '/api/v1/system/update/approval');
  update = await ok('POST', '/api/v1/system/update', { approvalId: ask2.approvalId, confirm: 'Update' });
  assert.ok(fs.existsSync(UPDATE_REQUEST), 'signal file dropped');
  assert.equal(update.job.phase, 'requested');
  assert.equal((await api('POST', '/api/v1/system/update/approval')).status, 409, 'one update at a time');
  fs.rmSync(UPDATE_REQUEST, { force: true });
  fs.writeFileSync(path.join(UPDATE_STATE, 'status.json'), JSON.stringify({ phase: 'installing', message: 'Installing', at: new Date().toISOString(), startedAt: new Date().toISOString(), from: 'abc1234', to: '' }));
  fs.writeFileSync(path.join(UPDATE_STATE, 'update.log'), 'step one\nusing https://x-access-token:ghp_secret123@github.com\n');
  update = await ok('GET', '/api/v1/system/update');
  assert.equal(update.job.phase, 'installing');
  assert.ok(update.log.join('\n').includes('***@github.com') && !update.log.join('\n').includes('ghp_secret123'), 'tokens scrubbed from the log');
  fs.rmSync(path.join(UPDATE_STATE, 'status.json'), { force: true });
  pass('update: approval phrase, signal file only, progress and scrubbed log read back, one at a time');

  console.log(`\n${passed} agent checks passed`);
}

main().catch((error) => {
  console.error(`FAIL ${error.stack || error}`);
  process.exit(1);
});

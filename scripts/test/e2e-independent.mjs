#!/usr/bin/env node
// Independent projects, end to end against the real gateway, engine, git and Vite dev server:
// new projects with a repository of their own (no backend, an existing Supabase, a new one made
// through the Management API), Copy and continue from a Lovable-connected project with unsent and
// unsaved work, copying straight from GitHub, and switching an app's code to your own Supabase.
// GitHub is a folder of bare repositories (WORKBENCH_GIT_HOST); Supabase is a local stand-in.
//
// The gateway must run with: WORKBENCH_SUPABASE_API_URL=http://127.0.0.1:4610
//   WORKBENCH_TEST_ALLOW_LOCAL_DB=1 WORKBENCH_SUPABASE_POLL_MS=200 WORKBENCH_LOCAL_GIT_OWNER=me
//
//   node scripts/test/e2e-independent.mjs [gatewayUrl] [remotesDir]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const G = process.argv[2] || 'http://127.0.0.1:8787';
const REMOTES = process.argv[3] || '/tmp/wbtest/remotes';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
const RUN = crypto.randomBytes(3).toString('hex');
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
async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function job(started, label, timeoutMs = 240_000) {
  const done = await waitFor(async () => { const j = await ok('GET', `/api/v1/jobs/${started.jobId}`); return j.status !== 'running' && j; }, timeoutMs, label);
  return done;
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const remote = (owner, name) => path.join(REMOTES, owner, `${name}.git`);
const show = (bare, file) => git(bare, 'show', `main:${file}`);

/* ---------------------------------------------------- Supabase stand-in */
// Data API: /auth/v1/settings answers 200 only for the browser key it was given.
// Management API: organizations, project creation (with a plan limit), status, keys.
const PUB = `sb_publishable_${crypto.randomBytes(12).toString('base64url')}`;
const NEW_PUB = `sb_publishable_${crypto.randomBytes(12).toString('base64url')}`;
const SECRET = `sb_secret_${crypto.randomBytes(12).toString('base64url')}`;
const ACCESS = `sbp_${crypto.randomBytes(20).toString('hex')}`;
const made = new Map();
const supa = http.createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/auth/v1/settings') return req.headers.apikey === PUB || req.headers.apikey === NEW_PUB ? send(200, { external: {} }) : send(401, { message: 'Invalid API key' });
  if (req.headers.authorization !== `Bearer ${ACCESS}`) return send(401, { message: 'Unauthorized' });
  if (url.pathname === '/v1/organizations') return send(200, [{ id: 'org-kesjr', slug: 'kesjr', name: 'KESJr' }]);
  if (url.pathname === '/v1/projects' && req.method === 'POST') {
    const body = JSON.parse(raw);
    assert.equal(body.organization_slug, 'kesjr');
    assert.ok(body.db_pass.length >= 24, 'a strong database password is generated');
    if (/limit/i.test(body.name)) return send(402, { message: 'The following organization members have reached their maximum limits for the number of active free projects within organizations where they are an administrator or owner' });
    const ref = Array.from(crypto.randomBytes(20), (b) => 'abcdefghijklmnopqrstuvwxyz'[b % 26]).join('');
    made.set(ref, { name: body.name, polls: 0 });
    return send(201, { id: ref, ref, organization_slug: 'kesjr', name: body.name, region: 'us-east-1', created_at: new Date().toISOString(), status: 'COMING_UP' });
  }
  const project = /^\/v1\/projects\/([a-z]{20})(\/api-keys)?$/.exec(url.pathname);
  if (project && made.has(project[1])) {
    const entry = made.get(project[1]);
    if (project[2]) return send(200, [
      { name: 'anon', type: 'legacy', api_key: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.x' },
      { name: 'default', type: 'publishable', api_key: NEW_PUB },
      { name: 'default', type: 'secret', api_key: SECRET },
    ]);
    entry.polls += 1;
    return send(200, { ref: project[1], region: 'us-east-1', status: entry.polls < 3 ? 'COMING_UP' : 'ACTIVE_HEALTHY' });
  }
  return send(404, { message: 'not found' });
});
await new Promise((resolve) => supa.listen(4610, '127.0.0.1', resolve));
const DATA_API = 'http://127.0.0.1:4610';

try {
  await ok('POST', '/api/v1/auth/login', { passphrase: PASS });
  const status = await ok('GET', '/api/v1/system/status');
  const projectsDir = status.engine.projectsDir;

  /* ---------------------------------------------------- 1. new project */
  const name = `Sunny Plants ${RUN}`;
  const repoName = `sunny-plants-${RUN}`;
  const created = await job(await ok('POST', '/api/v1/projects/new', { name, private: true }), 'new project');
  assert.equal(created.status, 'succeeded', created.error);
  const P = created.result;
  const bare = remote('me', repoName);
  assert.ok(fs.existsSync(bare), 'repository made');
  assert.equal(git(bare, 'log', '--format=%s', 'main'), `Start ${name}`);
  assert.equal(JSON.parse(show(bare, 'package.json')).name, repoName);
  assert.match(show(bare, 'index.html'), new RegExp(`<title>${name}</title>`));
  assert.ok(show(bare, '.gitignore').includes('node_modules'));
  assert.ok(show(bare, 'package-lock.json').includes(`"name": "${repoName}"`), 'lockfile shipped, so the preview install leaves nothing unsaved');
  assert.throws(() => show(bare, '.env'), 'no backend, no .env');
  assert.equal(P.origin.kind, 'created');
  assert.equal(P.independent, true);
  assert.equal(P.name, name);
  assert.equal(P.repo.fullName, `me/${repoName}`);
  const knowledge = await ok('GET', `/api/v1/projects/${P.id}/knowledge`);
  assert.equal(knowledge.playbook.id, 'lovable-react-own');
  assert.ok(!/may also be edited in Lovable/.test(knowledge.playbook.text) && /not connected to Lovable/.test(knowledge.playbook.text));
  pass('new project: its own repository, the starter committed to main, marked independent, agent told it has no Lovable tie');

  // The preview runs it: install from the shipped lockfile, Vite serves the page
  const started = await ok('POST', `/api/v1/projects/${P.id}/preview/start`);
  const page = await waitFor(async () => { const r = await fetch(started.url, { headers: { Cookie: cookie } }); return r.status === 200 && (await r.text()); }, 300_000, 'preview of the new project');
  assert.match(page, new RegExp(`<title>${name}</title>`));
  const indexModule = await fetch(new URL('/src/pages/Index.tsx', started.url), { headers: { Cookie: cookie } }).then((r) => r.text());
  assert.ok(indexModule.includes(name), 'the page module compiles and carries the name');
  const css = await fetch(new URL('/src/index.css', started.url), { headers: { Cookie: cookie } }).then((r) => r.text());
  assert.ok(/--background|bg-background|background-color/.test(css), 'Tailwind processed the design tokens');
  const dir = path.join(projectsDir, P.id);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'installing for the preview left no unsaved files');
  await ok('POST', `/api/v1/projects/${P.id}/preview/stop`);
  pass('new project previews: dependencies installed from the lockfile, Vite and Tailwind serve the page, nothing left unsaved');

  // Awkward names are escaped where they land
  const odd = `Kenny's "Big" <App> ${RUN}`;
  const oddJob = await job(await ok('POST', '/api/v1/projects/new', { name: odd, repoName: `odd-${RUN}` }), 'odd name');
  assert.equal(oddJob.status, 'succeeded', oddJob.error);
  const oddBare = remote('me', `odd-${RUN}`);
  assert.ok(show(oddBare, 'index.html').includes(`<title>Kenny's &quot;Big&quot; &lt;App&gt; ${RUN}</title>`));
  assert.ok(show(oddBare, 'src/pages/Index.tsx').includes(`{"Kenny's \\"Big\\" <App> ${RUN}"}`));
  assert.equal(JSON.parse(show(oddBare, 'package.json')).name, `odd-${RUN}`);
  pass('names with quotes and angle brackets are escaped in HTML, code and package.json');

  // Name taken, bad names, and reusing an empty repository from a stopped attempt
  const taken = await job(await ok('POST', '/api/v1/projects/new', { name: 'Again', repoName }), 'taken');
  assert.equal(taken.status, 'failed');
  assert.match(taken.error, /already a repository called me\/sunny-plants-.*Pick another name/);
  const bad = await api('POST', '/api/v1/projects/new', { name: 'x', repoName: 'no spaces allowed' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /letters, numbers, dashes/);
  assert.equal((await api('POST', '/api/v1/projects/new', { name: '   ' })).status, 400);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote('me', `leftover-${RUN}`)]);
  const reused = await job(await ok('POST', '/api/v1/projects/new', { name: `Leftover ${RUN}` }), 'leftover');
  assert.equal(reused.status, 'succeeded', reused.error);
  assert.ok(reused.log.some((line) => /Using the empty repository me\/leftover/.test(line)));
  pass('taken names are refused in plain words, bad names never reach GitHub, an empty repo from a stopped attempt is reused');

  /* -------------------------------------- 2. new project, your Supabase */
  const secretTry = await job(await ok('POST', '/api/v1/projects/new', { name: `Secret ${RUN}`, backend: { mode: 'existing', url: DATA_API, key: SECRET } }), 'secret key');
  assert.equal(secretTry.status, 'failed');
  assert.match(secretTry.error, /That is a secret key/);
  assert.ok(!fs.existsSync(remote('me', `secret-${RUN}`)), 'nothing made when the backend check fails');
  const wrongKey = await job(await ok('POST', '/api/v1/projects/new', { name: `Wrong ${RUN}`, backend: { mode: 'existing', url: DATA_API, key: `sb_publishable_${'z'.repeat(20)}` } }), 'wrong key');
  assert.match(wrongKey.error, /Supabase refused that key/);
  const withDb = await job(await ok('POST', '/api/v1/projects/new', { name: `Garden Log ${RUN}`, backend: { mode: 'existing', url: DATA_API, key: PUB } }), 'existing backend');
  assert.equal(withDb.status, 'succeeded', withDb.error);
  const dbBare = remote('me', `garden-log-${RUN}`);
  const env = show(dbBare, '.env');
  assert.ok(env.includes(`VITE_SUPABASE_URL="${DATA_API}"`) && env.includes(`VITE_SUPABASE_PUBLISHABLE_KEY="${PUB}"`));
  assert.ok(!env.includes('sb_secret_'));
  assert.match(show(dbBare, 'src/integrations/supabase/client.ts'), /import\.meta\.env\.VITE_SUPABASE_URL/);
  pass('new project on your Supabase: secret keys refused, wrong keys refused before anything is made, .env and client written');

  // A brand-new Supabase project made for it through the Management API
  await ok('PUT', '/api/v1/settings/supabase-token', { token: ACCESS });
  const madeDb = await job(await ok('POST', '/api/v1/projects/new', { name: `Recipe Box ${RUN}`, backend: { mode: 'create' } }), 'create backend');
  assert.equal(madeDb.status, 'succeeded', madeDb.error);
  const ref = [...made.keys()].find((key) => made.get(key).name === `Recipe Box ${RUN}`);
  const madeEnv = show(remote('me', `recipe-box-${RUN}`), '.env');
  assert.ok(madeEnv.includes(`VITE_SUPABASE_URL="https://${ref}.supabase.co"`) && madeEnv.includes(`VITE_SUPABASE_PUBLISHABLE_KEY="${NEW_PUB}"`) && madeEnv.includes(`VITE_SUPABASE_PROJECT_ID="${ref}"`));
  assert.equal(show(remote('me', `recipe-box-${RUN}`), 'supabase/config.toml').trim(), `project_id = "${ref}"`);
  assert.ok(!JSON.stringify(madeDb).includes(SECRET), 'the secret key never comes back to the phone');
  const target = await ok('GET', `/api/v1/projects/${madeDb.result.id}/database`);
  assert.equal(target.target?.url, `https://${ref}.supabase.co`, JSON.stringify(target.target));
  assert.ok(madeDb.log.some((line) => /Waiting for it to start/.test(line)) && madeDb.log.some((line) => /keys are ready/.test(line)));
  pass('new Supabase project made for it: waits until healthy, publishable key in .env, secret key kept on the server as the database target');

  const limited = await job(await ok('POST', '/api/v1/projects/new', { name: `Limit Test ${RUN}`, backend: { mode: 'create' } }), 'plan limit');
  assert.equal(limited.status, 'succeeded', limited.error);
  assert.match(limited.result.warnings[0], /No backend yet: Supabase won't make another project on this plan .*free plan allows 2 active projects/);
  assert.throws(() => show(remote('me', `limit-test-${RUN}`), '.env'));
  pass('Supabase plan limit: the project is still made, without a backend, and the reason is spelled out');

  /* ------------------------- 3. Copy and continue from a Lovable project */
  const OLD_REF = 'lovableoldrefabcdefg';
  const OLD_URL = `https://${OLD_REF}.supabase.co`;
  const OLD_KEY = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiIsInJlZiI6Im9sZCJ9.sig';
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'lovable-'));
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), text); };
  write('package.json', JSON.stringify({ name: 'vite_react_shadcn_ts', private: true, scripts: { dev: 'vite' }, devDependencies: { 'lovable-tagger': '^1.1.7', vite: '^5' } }, null, 2));
  write('.env', `VITE_SUPABASE_PROJECT_ID="${OLD_REF}"\nVITE_SUPABASE_PUBLISHABLE_KEY="${OLD_KEY}"\nVITE_SUPABASE_URL="${OLD_URL}"\n`);
  write('supabase/config.toml', `project_id = "${OLD_REF}"\n`);
  write('src/integrations/supabase/client.ts', `const SUPABASE_URL = "${OLD_URL}";\nconst SUPABASE_PUBLISHABLE_KEY = "${OLD_KEY}";\nexport { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY };\n`);
  write('src/pages/Index.tsx', `const hero = "${OLD_URL}/storage/v1/object/public/media/hero.jpg";\nexport default () => hero;\n`);
  write('src/lib/auth.ts', 'import { lovable } from "@lovable.dev/cloud-auth-js";\nexport const signIn = () => lovable.auth.signInWithOAuth("google");\n');
  git(src, 'init', '-q', '-b', 'main');
  git(src, '-c', 'user.name=gpt-engineer-app[bot]', '-c', 'user.email=bot@lovable.dev', 'add', '-A');
  git(src, '-c', 'user.name=gpt-engineer-app[bot]', '-c', 'user.email=bot@lovable.dev', 'commit', '-qm', 'Lovable: first version');
  fs.appendFileSync(path.join(src, 'src/pages/Index.tsx'), '// tweak\n');
  git(src, '-c', 'user.name=gpt-engineer-app[bot]', '-c', 'user.email=bot@lovable.dev', 'commit', '-qam', 'Lovable: tweak');
  const lovableRepo = remote('me', `lovable-app-${RUN}`);
  execFileSync('git', ['clone', '-q', '--bare', src, lovableRepo]);
  execFileSync('git', ['-C', lovableRepo, 'config', 'uploadpack.allowFilter', 'true']);
  execFileSync('git', ['-C', lovableRepo, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const lovableMain = git(lovableRepo, 'rev-parse', 'main');

  const imported = await job(await ok('POST', '/api/v1/github/import', { fullName: `me/lovable-app-${RUN}` }), 'import');
  assert.equal(imported.status, 'succeeded', imported.error);
  const L = imported.result;
  assert.equal(L.origin.kind, 'imported');
  assert.equal(L.independent, false);
  await ok('PUT', `/api/v1/projects/${L.id}/knowledge`, { instructions: 'Always use the forest green palette.' });
  const ldir = path.join(projectsDir, L.id);
  git(ldir, 'config', 'user.name', 'Workbench');
  git(ldir, 'config', 'user.email', 'wb@localhost');
  fs.writeFileSync(path.join(ldir, 'src/Checkpoint.tsx'), 'export const checkpoint = 1;\n');
  git(ldir, 'add', '-A');
  git(ldir, 'commit', '-qm', 'AI checkpoint: not sent yet');
  fs.appendFileSync(path.join(ldir, 'src/pages/Index.tsx'), '// unsaved edit\n');
  fs.writeFileSync(path.join(ldir, 'src/Brand New.tsx'), 'export const brandNew = true;\n');
  fs.writeFileSync(path.join(ldir, 'debug.log'), 'ignored? no, Lovable repos often lack a .gitignore\n');
  const before = { head: git(ldir, 'rev-parse', 'HEAD'), branch: git(ldir, 'branch', '--show-current'), status: git(ldir, 'status', '--porcelain', '--untracked-files=all'), index: git(ldir, 'ls-files', '-s') };

  const copied = await job(await ok('POST', `/api/v1/projects/${L.id}/copy`, { name: `My Own App ${RUN}`, repoName: `my-own-app-${RUN}` }), 'copy');
  assert.equal(copied.status, 'succeeded', copied.error);
  const C = copied.result;
  const cbare = remote('me', `my-own-app-${RUN}`);
  // The original is untouched: GitHub repo, working folder, branch, index, unsaved files
  assert.equal(git(lovableRepo, 'rev-parse', 'main'), lovableMain, 'the Lovable repository was not written to');
  assert.deepEqual({ head: git(ldir, 'rev-parse', 'HEAD'), branch: git(ldir, 'branch', '--show-current'), status: git(ldir, 'status', '--porcelain', '--untracked-files=all'), index: git(ldir, 'ls-files', '-s') }, before);
  // The copy has the full history, the unsent commit and the unsaved work
  const log = git(cbare, 'log', '--format=%s', 'main').split('\n');
  assert.deepEqual(log.slice(-2), ['Lovable: tweak', 'Lovable: first version'], 'history kept, oldest last');
  assert.ok(log.includes('Lovable: first version') && log.includes('Lovable: tweak') && log.includes('AI checkpoint: not sent yet'));
  assert.match(log[0], /^Work in progress when this copy was made \(3 files\)$/);
  assert.ok(show(cbare, 'src/pages/Index.tsx').includes('// unsaved edit'));
  assert.equal(show(cbare, 'src/Brand New.tsx').trim(), 'export const brandNew = true;');
  git(cbare, 'fsck', '--full', '--no-dangling');
  assert.equal(copied.result.unsavedIncluded, 3);
  assert.equal(C.origin.kind, 'copied');
  assert.equal(C.origin.from, `me/lovable-app-${RUN}`);
  assert.equal(C.independent, true);
  assert.equal(C.name, `My Own App ${RUN}`);
  const ck = await ok('GET', `/api/v1/projects/${C.id}/knowledge`);
  assert.equal(ck.instructions, 'Always use the forest green palette.');
  assert.ok(copied.log.some((line) => /still talks to the same backend/.test(line)));
  pass('Copy and continue: new repo with full history, the unsent commit and 3 unsaved files; the Lovable repo and the original workspace are untouched; instructions come along');

  // Copy straight from GitHub, without importing the original
  const straight = await job(await ok('POST', '/api/v1/github/copy', { fullName: `me/lovable-app-${RUN}`, name: `Straight Copy ${RUN}` }), 'github copy');
  assert.equal(straight.status, 'succeeded', straight.error);
  assert.equal(git(remote('me', `straight-copy-${RUN}`), 'rev-parse', 'main'), lovableMain, 'same commits, same ids');
  assert.equal(git(lovableRepo, 'rev-parse', 'main'), lovableMain);
  assert.equal(straight.result.origin.from, `me/lovable-app-${RUN}`);
  pass('copy straight from GitHub: identical history in a new repo, original untouched');

  /* ------------------------------------- 4. Point the code at your Supabase */
  // On the Lovable-connected original it needs a stronger phrase, and says why
  const lplan = await ok('GET', `/api/v1/projects/${L.id}/backend`);
  assert.equal(lplan.independent, false);
  assert.equal(lplan.phrase, 'disconnect lovable backend');
  assert.equal(lplan.current.url, OLD_URL);
  const refused = await api('POST', `/api/v1/projects/${L.id}/backend`, { url: DATA_API, key: PUB, confirm: 'use my supabase' });
  assert.equal(refused.status, 428);
  assert.match(refused.body.error, /shared with Lovable.*Copy and continue/);

  const cplan = await ok('GET', `/api/v1/projects/${C.id}/backend`);
  assert.equal(cplan.phrase, 'use my supabase');
  assert.ok(cplan.warnings.some((w) => /Sign-in with Google or Apple goes through Lovable/.test(w)));
  const cdir = path.join(projectsDir, C.id);
  assert.equal((await api('POST', `/api/v1/projects/${C.id}/backend`, { url: DATA_API, key: SECRET, confirm: 'Use my Supabase' })).body.code, 'secret_key');
  fs.writeFileSync(path.join(cdir, 'scratch.txt'), 'x');
  assert.equal((await api('POST', `/api/v1/projects/${C.id}/backend`, { url: DATA_API, key: PUB, confirm: 'use my supabase' })).body.code, 'dirty');
  fs.rmSync(path.join(cdir, 'scratch.txt'));
  const switched = await ok('POST', `/api/v1/projects/${C.id}/backend`, { url: DATA_API, key: PUB, confirm: 'Use my Supabase!' });
  assert.deepEqual(switched.changed.sort(), ['.env', 'src/integrations/supabase/client.ts', 'src/pages/Index.tsx'].sort());
  const envNow = fs.readFileSync(path.join(cdir, '.env'), 'utf8');
  assert.ok(envNow.includes(`VITE_SUPABASE_URL="${DATA_API}"`) && envNow.includes(`VITE_SUPABASE_PUBLISHABLE_KEY="${PUB}"`));
  assert.ok(fs.readFileSync(path.join(cdir, 'src/pages/Index.tsx'), 'utf8').includes(`${DATA_API}/storage/v1/object/public/media/hero.jpg`), 'stored media links follow');
  const leftovers = spawnSync('git', ['grep', '-l', '-F', OLD_URL], { cwd: cdir, encoding: 'utf8' });
  assert.equal(leftovers.status, 1, `old address still in: ${leftovers.stdout}`);
  assert.equal(spawnSync('git', ['grep', '-l', '-F', OLD_KEY], { cwd: cdir, encoding: 'utf8' }).status, 1, 'old key gone everywhere');
  assert.equal(git(cdir, 'log', '-1', '--format=%s'), 'Use my own Supabase project');
  assert.equal(git(cdir, 'status', '--porcelain'), '');
  assert.ok(switched.warnings.length >= 1);
  pass('point the code at your Supabase: guarded on Lovable-shared repos, secret keys refused, .env, client and stored media links switched in one commit, Lovable-only sign-in flagged');

  console.log(`\n${passed} independent-project checks passed`);
} finally {
  supa.close();
}

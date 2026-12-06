#!/usr/bin/env node
// Image Studio end to end, against a stand-in for Cloudflare's API (no real account needed).
//
// Run the gateway with WORKBENCH_CLOUDFLARE_API=http://127.0.0.1:4610 (test only), then:
//   node scripts/test/e2e-images.mjs <projectId>
// The stand-in listens on 4610 and accepts the token below. It returns a sample JPEG, and
// answers "daily allowance used up" for prompts containing LIMIT.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const G = process.env.WB_URL || 'http://127.0.0.1:8787';
const P = process.argv[2] || 'demo-app-9a982e';
const PROJECTS = process.env.WB_PROJECTS || '/tmp/wbtest/projects';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'cf-test-token-0123456789abcdefghij';
const NOPERM = `cfut_${'a1B2c3D4e5'.repeat(4)}9f8e7d6c`; // a real-looking token without Workers AI
const SAMPLE = fs.readFileSync(path.join(here, 'fixtures/studio-sample.jpg'));
const seen = [];

const stand = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const json = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/user/tokens/verify' && [TOKEN, NOPERM].some((t) => req.headers.authorization === `Bearer ${t}`)) return json(200, { success: true, result: { id: 'tok', status: 'active' } });
    if (req.headers.authorization === `Bearer ${NOPERM}`) return json(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    if (req.url === `/accounts/${ACCOUNT}/ai/models/search?per_page=1`) return json(200, { success: true, result: [{ name: '@cf/black-forest-labs/flux-1-schnell' }] });
    if (req.method === 'POST' && req.url === `/accounts/${ACCOUNT}/ai/run/@cf/black-forest-labs/flux-1-schnell`) {
      const input = JSON.parse(body);
      seen.push(input);
      if (/LIMIT/.test(input.prompt)) return json(429, { success: false, errors: [{ code: 4006, message: 'you have used up your daily free allocation of 10,000 neurons' }] });
      return json(200, { success: true, errors: [], result: { image: SAMPLE.toString('base64') } });
    }
    json(404, { success: false, errors: [{ message: 'not found' }] });
  });
}).listen(4610, '127.0.0.1');

let cookie = '';
async function api(method, url, body) {
  const res = await fetch(`${G}${url}`, { method, headers: { 'content-type': 'application/json', 'x-workbench': '1', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
const pass = (name) => console.log(`PASS ${name}`);

try {
  await api('POST', '/api/v1/auth/login', { passphrase: process.env.WB_PASSPHRASE || 'correct horse battery staple' });
  await api('PUT', '/api/v1/settings/connections/cloudflare', { token: null });

  const before = await api('GET', `/api/v1/projects/${P}/images`);
  assert.equal(before.body.connection.set, false);
  assert.equal((await api('POST', `/api/v1/projects/${P}/images`, { prompt: 'a cat' })).status, 412);
  pass('not connected: listing says so, creating is refused with a plain message');

  const wrong = await api('PUT', '/api/v1/settings/connections/cloudflare', { accountId: ACCOUNT, token: 'cf-wrong-token-0123456789abcdefghij' });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /doesn't recognize this token \(it said: Authentication error\)/);
  const badAccount = await api('PUT', '/api/v1/settings/connections/cloudflare', { accountId: 'nope', token: TOKEN });
  assert.equal(badAccount.status, 400);
  assert.match(badAccount.body.error, /32-character code.*4 characters/);
  const connect = (accountId, token) => api('PUT', '/api/v1/settings/connections/cloudflare', { accountId, token });
  const noPerm = await connect(ACCOUNT, NOPERM);
  assert.match(noPerm.body.error, /token works, but it can't use Workers AI on account 0123…cdef/);
  const GLOBAL = `cfk_${'x'.repeat(40)}abcd1234`;
  const globalKey = await connect(ACCOUNT, GLOBAL);
  assert.match(globalKey.body.error, /Global API Key/);
  const anId = await connect(ACCOUNT, 'fedcba9876543210fedcba9876543210');
  assert.match(anId.body.error, /looks like an ID/);
  const junk = await connect(ACCOUNT, 'my token is here please');
  assert.match(junk.body.error, /more than the token was copied/);
  for (const body of [wrong, badAccount, noPerm, globalKey, anId, junk]) assert.ok(!JSON.stringify(body.body).includes(GLOBAL) && !JSON.stringify(body.body).includes('fedcba9876543210fedcba') && !JSON.stringify(body.body).includes(NOPERM), 'refusals never echo the token');
  pass('connect: each paste mistake gets its own plain message, and none echo the token');

  // The whole test command Cloudflare shows after creating a token, pasted with an invisible
  // character, and the Account ID taken from a dashboard link
  const pasted = `curl "https://api.cloudflare.com/client/v4/user/tokens/verify" \\\n     -H "Authorization: Bearer ${TOKEN}\u200B"`;
  const ok = await connect(`https://dash.cloudflare.com/${ACCOUNT}/ai/workers-ai`, pasted);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.set, true);
  const status = await api('GET', '/api/v1/system/status');
  assert.ok(!JSON.stringify(status.body).includes(TOKEN), 'token never returned');
  assert.ok(!JSON.stringify(status.body).includes(ACCOUNT), 'full account id never returned');
  pass('connect: wrong token and bad account id refused; token checked with Cloudflare, stored, never returned');

  const made = await api('POST', `/api/v1/projects/${P}/images`, { prompt: 'neon rings on a dark background', steps: 20 });
  assert.equal(made.status, 200);
  assert.equal(seen.at(-1).steps, 8, 'steps capped at the model maximum');
  const id = made.body.image.id;
  const bytes = await api('GET', `/api/v1/projects/${P}/images/${id}`);
  assert.equal(bytes.status, 200);
  assert.ok(bytes.body.equals(SAMPLE));
  pass('create: prompt sent with steps capped at 8; image stored and served as the same JPEG');

  const limited = await api('POST', `/api/v1/projects/${P}/images`, { prompt: 'LIMIT please' });
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /free Cloudflare allowance is used up/);
  pass('daily allowance used up: a plain message, not a raw error');

  const dir = path.join(PROJECTS, P);
  fs.rmSync(path.join(dir, 'linkout'), { force: true });
  fs.symlinkSync('/tmp', path.join(dir, 'linkout'));
  for (const bad of ['../escape.jpg', '/etc/x.jpg', 'public/images/x.png', '.git/x.jpg', 'a/../../x.jpg', 'linkout/x.jpg', 'pub lic/x.jpg']) {
    const res = await api('POST', `/api/v1/projects/${P}/images/${id}/save`, { path: bad });
    assert.equal(res.status, 400, `refused ${bad}`);
  }
  fs.rmSync(path.join(dir, 'linkout'), { force: true });
  assert.ok(!fs.existsSync('/tmp/x.jpg'), 'nothing written through the link');
  pass('save: paths outside the project, through a linked folder, into .git or not ending in .jpg are refused');

  const target = `public/images/studio-test-${Date.now()}.jpg`;
  const saved = await api('POST', `/api/v1/projects/${P}/images/${id}/save`, { path: target });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(fs.readFileSync(path.join(dir, target)).equals(SAMPLE));
  assert.match(execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s']).toString(), /Add image/);
  assert.equal((await api('POST', `/api/v1/projects/${P}/images/${id}/save`, { path: target })).status, 409);
  assert.equal((await api('POST', `/api/v1/projects/${P}/images/${id}/save`, { path: target, overwrite: true })).status, 200);
  pass('save: written into the project and committed on its own; an existing file needs Replace');

  const list = await api('GET', `/api/v1/projects/${P}/images`);
  assert.equal(list.body.images.find((image) => image.id === id).savedTo, target);
  assert.equal((await api('DELETE', `/api/v1/projects/${P}/images/${id}`)).status, 200);
  assert.equal((await api('GET', `/api/v1/projects/${P}/images/${id}`)).status, 404);
  pass('gallery remembers where it was saved; delete removes it');
} finally {
  stand.close();
}

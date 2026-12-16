#!/usr/bin/env node
// Requests that used to be able to take the gateway down, file paths that must stay inside the
// project, and compressed assets. Runs against the live test stack.
//
//   node scripts/test/e2e-hardening.mjs [gatewayUrl] [projectId]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

const G = new URL(process.argv[2] || 'http://127.0.0.1:8787');
const PROJECT = process.argv[3] || 'demo-app-f6877d';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
let passed = 0;
const pass = (name) => { passed += 1; console.log(`PASS ${name}`); };

/** A request with the path sent exactly as written (fetch would tidy malformed ones) */
function raw(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: G.hostname, port: G.port, path, method, headers: { 'X-Workbench': '1', Origin: G.origin, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
const alive = async () => assert.equal((await raw('/api/v1/auth/session')).status, 200, 'gateway still answering');

async function main() {
  const login = await raw('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { passphrase: PASS } });
  assert.equal(login.status, 200);
  cookie = String(login.headers['set-cookie']).split(';')[0];

  const badPath = await raw('/%E0%A4%A');
  assert.equal(badPath.status, 400);
  await alive();
  pass('a malformed address gets 400 and the gateway keeps running');

  const badCookie = await raw('/api/v1/auth/session', { headers: { Cookie: 'wb_session=%E0%A4%A; other=%' } });
  assert.equal(badCookie.status, 200);
  assert.equal(JSON.parse(badCookie.body).authenticated, false);
  await alive();
  pass('a malformed cookie counts as signed out instead of crashing');

  const upgrade = await new Promise((resolve) => {
    const socket = net.connect(Number(G.port), G.hostname, () => socket.write(`GET /socket HTTP/1.1\r\nHost: ${G.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: wb_session=%E0%A4%A\r\n\r\n`));
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => resolve(text));
    socket.on('error', () => resolve(text));
  });
  assert.match(upgrade, /^HTTP\/1\.1 401/);
  await alive();
  pass('a socket upgrade with a malformed cookie is refused, not fatal');

  const badParam = await raw('/api/v1/projects/%E0%A4%A', { headers: { Cookie: cookie } });
  assert.equal(badParam.status, 400);
  pass('a malformed project id is a 400');

  const fileUrl = (path) => `/api/v1/projects/${PROJECT}/file?path=${encodeURIComponent(path)}`;
  assert.equal((await raw(fileUrl('src/App.tsx'), { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await raw(fileUrl('./src/App.tsx'), { headers: { Cookie: cookie } })).status, 200);
  for (const [path, status] of [['../outside.txt', 400], ['/etc/passwd', 400], ['src/../../x', 400], ['src/../.git/config', 403], ['.GIT/hooks/pre-commit', 403]]) {
    const read = await raw(fileUrl(path), { headers: { Cookie: cookie } });
    assert.equal(read.status, status, `GET ${path}`);
    const write = await raw(`/api/v1/projects/${PROJECT}/file`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: { path, content: 'x' } });
    assert.equal(write.status, status, `PUT ${path}`);
  }
  pass('files open and save only inside the project, never in .git');

  const page = (await raw('/', { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8');
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
  assert.ok(script, 'index.html names its script');
  const plain = await raw(script, { headers: { 'Accept-Encoding': 'identity' } });
  const br = await raw(script, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
  const gz = await raw(script, { headers: { 'Accept-Encoding': 'gzip, deflate' } });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(br.body.length < plain.body.length / 3, `Brotli copy is much smaller (${br.body.length} vs ${plain.body.length})`);
  assert.ok(zlib.brotliDecompressSync(br.body).equals(plain.body));
  assert.ok(zlib.gunzipSync(gz.body).equals(plain.body));
  assert.match(String(br.headers.vary), /Accept-Encoding/);
  pass(`the app downloads compressed: ${Math.round(plain.body.length / 1024)} kB of script arrives as ${Math.round(br.body.length / 1024)} kB`);

  // A new passphrase set from the console signs every device out at once, with no restart
  const DATA = process.env.WB_TEST_DATA_DIR || '/tmp/wbtest/gateway-data';
  const setPassphrase = (value) => execFileSync('node', ['gateway/dist/scripts/set-passphrase.js'], { input: `${value}\n`, env: { ...process.env, WORKBENCH_DATA_DIR: DATA }, encoding: 'utf8' });
  assert.equal((await raw('/api/v1/projects', { headers: { Cookie: cookie } })).status, 200);
  try {
    setPassphrase('a brand new passphrase 2027');
    assert.equal((await raw('/api/v1/projects', { headers: { Cookie: cookie } })).status, 401, 'old session is over at once');
    const signIn = (passphrase) => raw('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { passphrase } });
    assert.equal((await signIn(PASS)).status, 401, 'old passphrase refused');
    const fresh = await signIn('a brand new passphrase 2027');
    assert.equal(fresh.status, 200, 'new passphrase works');
    const freshCookie = String(fresh.headers['set-cookie']).split(';')[0];
    assert.equal((await raw('/api/v1/projects', { headers: { Cookie: freshCookie } })).status, 200);
  } finally {
    setPassphrase(PASS);
  }
  assert.equal((await raw('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { passphrase: PASS } })).status, 200);
  pass('a passphrase reset from the console signs every device out immediately, without a restart');

  console.log(`\n${passed} hardening checks passed`);
}

main().catch((error) => {
  console.error(`FAIL ${error.stack || error}`);
  process.exit(1);
});

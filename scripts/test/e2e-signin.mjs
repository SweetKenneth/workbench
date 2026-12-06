#!/usr/bin/env node
// A signed-out agent must be said plainly, fast: a run whose sign-in is rejected ends within
// seconds with what to do (Claude Code would otherwise retry for minutes while the app showed
// "working"), status stops saying "ready", and the next good run clears it.
//
//   node scripts/test/e2e-signin.mjs [projectId] [gatewayUrl] [fakeModelUrl]
import assert from 'node:assert/strict';

const P = process.argv[2] || 'demo-app-9a982e';
const G = process.argv[3] || 'http://127.0.0.1:8787';
const MODEL = process.argv[4] || 'http://127.0.0.1:4599';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
let passed = 0;
const pass = (name) => { passed += 1; console.log(`PASS ${name}`); };

async function api(method, path, body) {
  const res = await fetch(G + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workbench': '1', Origin: G, ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return { status: res.status, body: await res.json().catch(() => null) };
}
const scenario = (value) => fetch(`${MODEL}/__scenario`, { method: 'POST', body: JSON.stringify(value) });

async function runUntilDone(prompt, limitSeconds) {
  const started = await api('POST', `/api/v1/projects/${P}/runs`, { prompt, mode: 'plan', agent: 'claude', model: 'claude-sonnet-5-5' });
  assert.equal(started.status, 200, `${started.status} ${JSON.stringify(started.body)}`);
  const id = started.body.run.id;
  const t0 = Date.now();
  while (Date.now() - t0 < limitSeconds * 1000) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const run = ((await api('GET', `/api/v1/projects/${P}/runs`)).body?.runs ?? []).find((item) => item.id === id);
    if (run && run.status !== 'running') return { run, seconds: (Date.now() - t0) / 1000 };
  }
  throw new Error(`run still going after ${limitSeconds}s`);
}

async function main() {
  await api('POST', '/api/v1/auth/login', { passphrase: PASS });

  await scenario({ calls: [], answer: 'x', fail: { models: ['claude'], status: 401, message: 'OAuth token has expired. Please obtain a new token or refresh your existing token.' } });
  const { run, seconds } = await runUntilDone('What does this app do?', 30);
  assert.equal(run.status, 'failed');
  assert.match(run.errors[0], /isn't signed in anymore/);
  assert.equal(run.errors.length, 1, `said once: ${JSON.stringify(run.errors)}`);
  pass(`rejected sign-in ends the run in ${seconds.toFixed(1)}s with what to do, said once`);

  const status = (await api('GET', '/api/v1/system/status')).body;
  assert.equal(status.agents.claude.signedIn, false);
  assert.match(status.agents.claude.error, /Sign in again/);
  pass('status no longer says Claude is ready');

  await scenario({ calls: [], answer: 'This app greets people.' });
  const good = await runUntilDone('What does this app do?', 90);
  assert.equal(good.run.status, 'succeeded', JSON.stringify(good.run.errors));
  assert.equal((await api('GET', '/api/v1/system/status')).body.agents.claude.signedIn, true);
  pass('a run that works clears it');

  console.log(`\n${passed} sign-in checks passed`);
}

main().catch((error) => {
  console.error(`FAIL ${error.stack || error}`);
  process.exit(1);
});

#!/usr/bin/env node
// Music library, end to end against a running gateway: upload, list with readable titles,
// byte-range streaming (Safari on iPhone needs it), refusals, and removal.
//
//   node scripts/test/e2e-music.mjs [gatewayUrl]
import assert from 'node:assert/strict';

const G = process.argv[2] || 'http://127.0.0.1:8787';
const PASS = process.env.WB_PASSPHRASE || 'correct horse battery staple';
let cookie = '';
let passed = 0;
const pass = (name) => { passed += 1; console.log(`PASS ${name}`); };

async function call(method, path, { body, headers = {}, auth = true } = {}) {
  const res = await fetch(`${G}${path}`, {
    method,
    headers: { 'X-Workbench': '1', Origin: G, ...(auth && cookie ? { Cookie: cookie } : {}), ...headers },
    body,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return res;
}

async function main() {
  await call('POST', '/api/v1/auth/login', { body: JSON.stringify({ passphrase: PASS }), headers: { 'Content-Type': 'application/json' } });

  // A tiny file that looks like an MP3 (ID3 header) is enough for the library's checks
  const song = Buffer.concat([Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000', 'latin1'), Buffer.alloc(4096, 7)]);
  const up = await call('POST', '/api/v1/music', { body: song, headers: { 'X-Filename': encodeURIComponent('Cite_Your_Sources_-_usesuno.com.mp3'), 'Content-Type': 'audio/mpeg' } });
  assert.equal(up.status, 200, await up.clone().text());
  const { track } = await up.json();
  assert.equal(track.title, 'Cite Your Sources');
  pass('upload: an MP3 is stored and its title cleaned up');

  const list = await (await call('GET', '/api/v1/music')).json();
  assert.ok(list.tracks.some((item) => item.id === track.id));
  assert.equal(list.tracks.find((item) => item.id === track.id).file, undefined, 'file names stay on the server');
  pass('list shows the song');

  const part = await call('GET', `/api/v1/music/${track.id}`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-9/${song.length}`);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  const tail = await call('GET', `/api/v1/music/${track.id}`, { headers: { Range: 'bytes=-6' } });
  assert.equal(tail.status, 206);
  assert.equal((await tail.arrayBuffer()).byteLength, 6);
  const whole = await call('GET', `/api/v1/music/${track.id}`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal((await whole.arrayBuffer()).byteLength, song.length);
  const beyond = await call('GET', `/api/v1/music/${track.id}`, { headers: { Range: `bytes=${song.length + 5}-` } });
  assert.equal(beyond.status, 416);
  pass('streaming: ranges (206), whole file (200), out of range (416)');

  assert.equal((await call('GET', `/api/v1/music/${track.id}`, { auth: false })).status, 401);
  assert.equal((await call('POST', '/api/v1/music', { body: Buffer.from('ID3 nope'), auth: false })).status, 401);
  const notAudio = await call('POST', '/api/v1/music', { body: Buffer.from('<html>not a song at all</html>'), headers: { 'X-Filename': 'song.mp3' } });
  assert.equal(notAudio.status, 415);
  assert.equal((await call('GET', '/api/v1/music/..%2F..%2Fsessions.json')).status, 400);
  const noHeader = await fetch(`${G}/api/v1/music`, { method: 'POST', headers: { Cookie: cookie }, body: song });
  assert.equal(noHeader.status, 403, 'uploads need the app header (no cross-site posts)');
  pass('refused: signed out, not audio, path tricks, cross-site upload');

  const removed = await call('DELETE', `/api/v1/music/${track.id}`);
  assert.equal(removed.status, 200);
  assert.equal((await call('GET', `/api/v1/music/${track.id}`)).status, 404);
  pass('remove deletes the song and its file');

  console.log(`\n${passed} music checks passed`);
}

main().catch((error) => {
  console.error(`FAIL ${error.stack || error}`);
  process.exit(1);
});

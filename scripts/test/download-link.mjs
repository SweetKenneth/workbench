#!/usr/bin/env node
// Tests "Download to server" (database backups fetched from a link) against the built gateway code.
// Real: the gateway's download code, pg_restore --list on the fetched file, disk checks.
// Stand-in: a local web server playing the storage host (redirects, expired links, wrong length).
//
//   node scripts/test/download-link.mjs <lovable-export.backup>
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const fixture = process.argv[2] || '/tmp/wbtest/db/lovable-export.backup';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dl-'));
process.env.WORKBENCH_DATA_DIR = dataDir;
process.env.WORKBENCH_SECRET_KEY ||= crypto.randomBytes(32).toString('base64');
process.env.WORKBENCH_ENV_FILE = '/dev/null';

const body = fs.readFileSync(fixture);
const server = http.createServer((req, res) => {
  if (req.url === '/redirect') { res.writeHead(302, { Location: '/files/export.backup?token=abc' }); return res.end(); }
  if (req.url === '/to-private') { res.writeHead(302, { Location: 'https://10.0.0.5/x' }); return res.end(); }
  if (req.url === '/expired') { res.writeHead(400); return res.end('{"error":"InvalidJWT"}'); }
  if (req.url === '/short') { res.writeHead(200, { 'Content-Length': String(body.length + 100) }); res.write(body); return res.destroy(); }
  if (req.url.startsWith('/files/')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length), 'Content-Disposition': 'attachment; filename="database_export_30_11_26.backup"' });
    return res.end(body);
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const { downloadSource, isBlockedAddress } = await import('../../gateway/dist/src/database.js');
const lines = [];
const log = (line) => lines.push(line);
const fails = async (promise, pattern) => {
  try { await promise; } catch (error) { assert.match(error.message, pattern); return; }
  assert.fail(`expected failure matching ${pattern}`);
};

// Without the test hook, private and plain-http links are refused before any request
for (const address of ['127.0.0.1', '10.1.2.3', '192.168.1.9', '172.20.0.1', '169.254.169.254', '100.114.182.25', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
  assert.equal(isBlockedAddress(address), true, address);
}
for (const address of ['104.18.12.33', '2606:4700::1']) assert.equal(isBlockedAddress(address), false, address);
await fails(downloadSource('p1', `${base}/files/x.backup`, log), /Only https/);
await fails(downloadSource('p1', 'https://127.0.0.1/x', log), /private address/);
await fails(downloadSource('p1', 'https://localhost/x', log), /private address/);
await fails(downloadSource('p1', 'not a link', log), /not a valid link/);
console.log('PASS private, tailnet, metadata and plain-http links refused before any request');

process.env.WORKBENCH_TEST_ALLOW_LOCAL_LINKS = '1';

// A redirect to a signed link, like a storage host does: followed, file hashed and recognised
const { source } = await downloadSource('p1', `${base}/redirect`, log);
assert.equal(source.kind, 'pgdump');
assert.equal(source.filename, 'database_export_30_11_26.backup');
assert.equal(source.bytes, body.length);
assert.equal(source.sha256, crypto.createHash('sha256').update(body).digest('hex'));
assert.equal(source.inspection.hasAuthUsers, true);
assert.ok(!lines.join('\n').includes('token=abc'), 'the signed part of the link is never logged');
console.log(`PASS redirect followed; ${source.bytes} bytes saved, sha256 matches, recognised as a Lovable export with auth users`);

// A redirect that lands on a private address is refused at that hop
await fails(downloadSource('p1', `${base}/to-private`, log), /private address/);
console.log('PASS redirect to a private address refused');

// Expired signed link: plain message, nothing kept
await fails(downloadSource('p1', `${base}/expired`, log), /expired/);
// Connection cut short: refused, partial file removed
await fails(downloadSource('p1', `${base}/short`, log), /ended early|cut off|Could not reach/);
const kept = fs.readdirSync(path.join(dataDir, 'db-sources', 'p1')).filter((name) => name.startsWith('src_'));
assert.equal(kept.length, 1, 'only the good download is kept');
console.log('PASS expired link explained; cut-off transfer refused and its partial file removed');

server.close();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log('All download-link checks passed.');

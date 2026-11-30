#!/usr/bin/env node
// TEST TOOL ONLY. A tiny stand-in for the Supabase Data API (PostgREST) so the FAILSAFE
// restore path can run end to end: POST rows into a table, HEAD for an exact count.
import http from 'node:http';

const port = Number(process.argv[2] || 4600);
const key = process.argv[3] || 'svc-test-key';
const tables = new Map();

http.createServer((req, res) => {
  if (req.headers.apikey !== key) { res.writeHead(401).end('bad key'); return; }
  const url = new URL(req.url, 'http://x');
  const table = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\/?/, ''));
  if (!table) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"definitions":{}}'); return; }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const rows = tables.get(table) ?? new Map();
    if (req.method === 'POST') {
      for (const row of JSON.parse(body || '[]')) rows.set(row.id ?? Math.random(), row);
      tables.set(table, rows);
      res.writeHead(201).end();
      return;
    }
    if (req.method === 'HEAD' || req.method === 'GET') {
      res.writeHead(200, { 'content-range': `0-0/${rows.size}`, 'content-type': 'application/json' });
      res.end(req.method === 'GET' ? JSON.stringify([...rows.values()]) : undefined);
      return;
    }
    res.writeHead(405).end();
  });
}).listen(port, '127.0.0.1', () => console.log(`fake data api on ${port}`));

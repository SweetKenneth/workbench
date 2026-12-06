/**
 * Workbench gateway entry point.
 *
 *   phone / laptop ──(Tailscale)──▶ gateway :8787  ──loopback──▶ engine :3000 (patched Claudable)
 *                                   gateway :8790+ ──loopback──▶ preview dev servers
 *
 * Serves the built UI, the authenticated API, and the preview proxy ports.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { assertSafeConfig, config } from './config.js';
import { authenticate, isSecureRequest } from './auth.js';
import { checkEngine, engineHealth } from './engine.js';
import { sweepProjects } from './gitlock.js';
import { handleApi } from './routes.js';
import { closeAllPreviewProxies } from './preview-proxy.js';
import { audit } from './audit.js';

assertSafeConfig();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(req: http.IncomingMessage, res: http.ServerResponse) {
  const host = String(req.headers.host ?? '').split(':')[0] || 'localhost';
  const frameHosts = [`http://${host}:*`, `https://${host}:*`];
  if (config.previewOriginTemplate) frameHosts.push(new URL(config.previewOriginTemplate.replace('{port}', '1')).origin.replace(/:1$/, ':*'));
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      `frame-src 'self' ${frameHosts.join(' ')}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (isSecureRequest(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const root = config.webDist;
  let file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(root + path.sep) && file !== root) {
    res.writeHead(400).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // A missing file (say an old app version's script after an update) must be a plain 404.
    // Answering with index.html made Safari refuse it as a script and show a white screen.
    if (path.extname(url.pathname) || url.pathname.startsWith('/assets/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
      return;
    }
    file = path.join(root, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('The workspace UI is not built yet. Run `npm run build` in web/.');
    return;
  }
  const ext = path.extname(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    // The page itself is never stored, so a phone always gets the current app after an update
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : ext === '.html' ? 'no-store' : 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://workbench.local');
  securityHeaders(req, res);
  if (url.pathname.startsWith('/api/')) {
    void handleApi(req, res, url);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  serveStatic(req, res, url);
});

// No WebSocket endpoints on the main port; refuse upgrades outright
server.on('upgrade', (req, socket) => {
  const ok = authenticate(req);
  socket.end(`HTTP/1.1 ${ok ? '404 Not Found' : '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
});

server.headersTimeout = 30_000;
server.requestTimeout = 0; // event streams and uploads are long-lived; auth runs first

server.listen(config.port, config.bindHost, async () => {
  console.log(`[gateway] listening on http://${config.bindHost}:${config.port}`);
  const health = await checkEngine();
  sweepGitLocks();
  console.log(health.ok ? `[gateway] engine ok (${health.patchLevel}, Claudable ${health.upstreamVersion})` : `[gateway] engine not ready: ${health.error}`);
  audit({ action: 'gateway.start', outcome: 'ok', actor: 'system', detail: { bind: config.bindHost, port: config.port, engine: health.ok } });
});

// Git locks left in projects by a restart or an interrupted command are cleared once the
// projects folder is known (only when no git is running in that project)
let swept = false;
function sweepGitLocks() {
  if (swept) return;
  const dir = engineHealth().projectsDir;
  if (!dir) return;
  swept = true;
  try {
    const removed = sweepProjects(dir);
    if (removed) audit({ action: 'git.locks.cleared', outcome: 'ok', actor: 'system', detail: { removed } });
  } catch (error) {
    console.warn('[gateway] git lock sweep failed:', (error as Error).message);
  }
}

setInterval(() => void checkEngine().then(sweepGitLocks), 30_000).unref();

function shutdown() {
  closeAllPreviewProxies();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

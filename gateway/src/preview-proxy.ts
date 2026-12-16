/**
 * Authenticated preview proxy.
 *
 * The engine's dev servers listen on loopback only. Each running preview gets one
 * proxy port on the gateway's bind address (default range 8790-8799). Every request
 * and WebSocket upgrade must carry the owner's session; the session cookie is
 * removed before anything reaches the app. HTML responses get the preview bridge
 * script injected (element picker, runtime errors, route sync), so imported
 * repositories never need a file written into them for it.
 */

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { config } from './config.js';
import { authenticate, COOKIE, isSecureRequest } from './auth.js';
import { inspectorBridgeScript } from './engine.js';

interface ProxyEntry {
  projectId: string;
  proxyPort: number;
  targetPort: number;
  server: http.Server;
}

const byProject = new Map<string, ProxyEntry>();
const BRIDGE_PATH = '/__workbench/bridge.js';

function stripSessionCookie(header: string | undefined): string | undefined {
  if (!header) return header;
  const kept = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${COOKIE}=`));
  return kept.length ? kept.join('; ') : undefined;
}

function upstreamHeaders(req: IncomingMessage, targetPort: number): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  headers.host = `localhost:${targetPort}`;
  if (headers.origin) headers.origin = `http://localhost:${targetPort}`;
  if (headers.referer) {
    try {
      const ref = new URL(String(headers.referer));
      headers.referer = `http://localhost:${targetPort}${ref.pathname}${ref.search}`;
    } catch {
      delete headers.referer;
    }
  }
  const cookie = stripSessionCookie(req.headers.cookie);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;
  delete headers.authorization;
  headers['accept-encoding'] = 'identity';
  delete headers['x-forwarded-for'];
  delete headers['x-forwarded-host'];
  delete headers['x-forwarded-proto'];
  return headers;
}

function injectBridge(html: string): string {
  const tag = `<script src="${BRIDGE_PATH}" data-workbench-bridge></script>`;
  if (html.includes('data-workbench-bridge')) return html;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  return tag + html;
}

function rewriteResponseHeaders(headers: http.IncomingHttpHeaders, targetPort: number): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  delete out['x-frame-options'];
  const csp = out['content-security-policy'];
  if (typeof csp === 'string') {
    const kept = csp.split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors\b/i.test(d));
    out['content-security-policy'] = kept.join('; ');
  }
  if (typeof out.location === 'string') {
    out.location = out.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${targetPort}`), '');
  }
  return out;
}

function unauthorized(res: ServerResponse) {
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta name="viewport" content="width=device-width"><body style="font:15px system-ui;background:#0b0c0e;color:#c9ccd3;padding:24px">Preview is private. Sign in to the workspace in this browser first.</body>');
}

async function handle(entry: ProxyEntry, req: IncomingMessage, res: ServerResponse) {
  if (!authenticate(req)) return unauthorized(res);
  if (req.url === BRIDGE_PATH) {
    const script = await inspectorBridgeScript();
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(script);
    return;
  }
  const upstream = http.request(
    { host: 'localhost', port: entry.targetPort, method: req.method, path: req.url, headers: upstreamHeaders(req, entry.targetPort) },
    (upRes) => {
      const headers = rewriteResponseHeaders(upRes.headers, entry.targetPort);
      const type = String(upRes.headers['content-type'] ?? '');
      const isHtml = type.includes('text/html') && !upRes.headers['content-encoding'] && req.method !== 'HEAD';
      if (!isHtml) {
        res.writeHead(upRes.statusCode ?? 502, headers);
        upRes.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      upRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      upRes.on('end', () => {
        const body = Buffer.from(injectBridge(Buffer.concat(chunks).toString('utf8')));
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        headers['content-length'] = String(body.length);
        headers['cache-control'] = 'no-store';
        res.writeHead(upRes.statusCode ?? 200, headers);
        res.end(body);
      });
      upRes.on('error', () => res.destroy());
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end(`Preview server is not answering: ${error.message}`);
  });
  req.pipe(upstream);
}

function handleUpgrade(entry: ProxyEntry, req: IncomingMessage, socket: Duplex, head: Buffer) {
  if (!authenticate(req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  const target = net.connect({ host: 'localhost', port: entry.targetPort, autoSelectFamily: true });
  target.on('connect', () => {
    const headers = upstreamHeaders(req, entry.targetPort);
    delete headers['accept-encoding'];
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
    }
    target.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) target.write(head);
    target.pipe(socket);
    socket.pipe(target);
  });
  const close = () => {
    target.destroy();
    socket.destroy();
  };
  target.on('error', close);
  socket.on('error', close);
}

async function freePort(): Promise<number> {
  const used = new Set([...byProject.values()].map((entry) => entry.proxyPort));
  for (let port = config.previewProxyPorts.start; port <= config.previewProxyPorts.end; port += 1) {
    if (used.has(port)) continue;
    const ok = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, config.bindHost, () => probe.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error(`No free preview proxy port in ${config.previewProxyPorts.start}-${config.previewProxyPorts.end}`);
}

export async function ensurePreviewProxy(projectId: string, targetPort: number): Promise<number> {
  const existing = byProject.get(projectId);
  if (existing && existing.targetPort === targetPort) return existing.proxyPort;
  if (existing) closePreviewProxy(projectId);
  const proxyPort = await freePort();
  const entry = { projectId, proxyPort, targetPort } as ProxyEntry;
  entry.server = http.createServer((req, res) => {
    handle(entry, req, res).catch((error) => {
      console.error('[preview-proxy] request failed:', (error as Error).message);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end();
    });
  });
  entry.server.on('upgrade', (req, socket, head) => {
    try {
      handleUpgrade(entry, req, socket, head);
    } catch (error) {
      console.error('[preview-proxy] upgrade failed:', (error as Error).message);
      socket.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    entry.server.once('error', reject);
    entry.server.listen(proxyPort, config.bindHost, () => resolve());
  });
  byProject.set(projectId, entry);
  return proxyPort;
}

export function closePreviewProxy(projectId: string): void {
  const entry = byProject.get(projectId);
  if (!entry) return;
  entry.server.close();
  entry.server.closeAllConnections?.();
  byProject.delete(projectId);
}

export function previewProxyPort(projectId: string): number | null {
  return byProject.get(projectId)?.proxyPort ?? null;
}

export function previewOrigin(req: IncomingMessage, proxyPort: number): string {
  if (config.previewOriginTemplate) return config.previewOriginTemplate.replace('{port}', String(proxyPort));
  const host = String(req.headers.host ?? `${config.bindHost}:${config.port}`);
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return `${isSecureRequest(req) ? 'https' : 'http'}://${hostname}:${proxyPort}`;
}

export function closeAllPreviewProxies(): void {
  for (const projectId of [...byProject.keys()]) closePreviewProxy(projectId);
}

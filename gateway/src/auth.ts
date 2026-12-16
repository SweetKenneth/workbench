/**
 * Single-owner authentication.
 *
 *  - One passphrase, stored as a scrypt hash (set with `npm run set-passphrase`).
 *  - Sessions are random 256-bit ids in an HttpOnly, SameSite=Strict cookie; only
 *    their SHA-256 is stored. Sliding expiry, plus an absolute limit.
 *  - Mutating requests also need the X-Workbench header and a matching Origin,
 *    so a cross-site page cannot drive the API even if a cookie leaked into it.
 *  - An optional API token (stored as SHA-256) lets a local agent call the API.
 *  - Failed logins are rate limited per address and globally.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import { audit } from './audit.js';
import { HttpError, readJsonFile, safeDecode, sha256, writeJsonFile } from './util.js';

export const COOKIE = 'wb_session';
const ownerFile = () => path.join(config.dataDir, 'owner.json');
const sessionsFile = () => path.join(config.dataDir, 'sessions.json');

interface OwnerRecord {
  algorithm: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  hash: string;
  updatedAt: string;
}

interface SessionRecord {
  createdAt: number;
  lastSeen: number;
  userAgent: string;
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };

export function ownerConfigured(): boolean {
  return Boolean(readJsonFile<OwnerRecord | null>(ownerFile(), null));
}

export function setPassphrase(passphrase: string): void {
  if (passphrase.length < 12) throw new Error('Use at least 12 characters.');
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(passphrase, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  writeJsonFile(ownerFile(), {
    algorithm: 'scrypt',
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
    updatedAt: new Date().toISOString(),
  } satisfies OwnerRecord);
  // A new passphrase signs every device out
  writeJsonFile(sessionsFile(), {});
  sessions = null;
}

function verifyPassphrase(passphrase: string): boolean {
  const owner = readJsonFile<OwnerRecord | null>(ownerFile(), null);
  if (!owner) return false;
  const expected = Buffer.from(owner.hash, 'base64');
  const actual = crypto.scryptSync(passphrase, Buffer.from(owner.salt, 'base64'), expected.length, {
    N: owner.N,
    r: owner.r,
    p: owner.p,
    maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(expected, actual);
}

/* ----------------------------------------------------------------- sessions */

let sessions: Record<string, SessionRecord> | null = null;
let dirty = false;

function store(): Record<string, SessionRecord> {
  if (!sessions) sessions = readJsonFile<Record<string, SessionRecord>>(sessionsFile(), {});
  return sessions;
}

function flushSoon() {
  if (dirty) return;
  dirty = true;
  setTimeout(() => {
    dirty = false;
    writeJsonFile(sessionsFile(), store());
  }, 2000).unref();
}

const IDLE_MS = () => config.sessionDays * 24 * 3600 * 1000;
const ABSOLUTE_MS = 60 * 24 * 3600 * 1000;

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    out[part.slice(0, index).trim()] = safeDecode(part.slice(index + 1).trim());
  }
  return out;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (config.trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https') return true;
  return config.publicOrigin.startsWith('https://');
}

function cookieHeader(req: IncomingMessage, value: string, maxAgeSeconds: number): string {
  const secure = isSecureRequest(req) && !config.devInsecureCookies ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

/** When the passphrase was last set, read again only when owner.json changes (setPassphrase may run in another process) */
let ownerSetAt: { mtimeMs: number; at: number } | null = null;
function passphraseSetAt(): number {
  try {
    const { mtimeMs } = fs.statSync(ownerFile());
    if (ownerSetAt?.mtimeMs !== mtimeMs) {
      const owner = readJsonFile<OwnerRecord | null>(ownerFile(), null);
      ownerSetAt = { mtimeMs, at: owner ? Date.parse(owner.updatedAt) || 0 : 0 };
    }
    return ownerSetAt.at;
  } catch {
    return 0;
  }
}

export function sessionFromRequest(req: IncomingMessage): { id: string; record: SessionRecord } | null {
  const raw = parseCookies(req.headers.cookie)[COOKIE];
  if (!raw || !/^[A-Za-z0-9_-]{40,60}$/.test(raw)) return null;
  const id = sha256(raw);
  const record = store()[id];
  if (!record) return null;
  const now = Date.now();
  // Sessions from before the passphrase was last set are over, even if this process never restarted
  if (record.createdAt < passphraseSetAt() || now - record.lastSeen > IDLE_MS() || now - record.createdAt > ABSOLUTE_MS) {
    delete store()[id];
    flushSoon();
    return null;
  }
  if (now - record.lastSeen > 60_000) {
    record.lastSeen = now;
    flushSoon();
  }
  return { id, record };
}

function bearerOk(req: IncomingMessage): boolean {
  if (!config.apiTokenHash) return false;
  const header = String(req.headers.authorization ?? '');
  const match = /^Bearer\s+(\S{32,200})$/.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(sha256(match[1]), 'hex');
  const expected = Buffer.from(config.apiTokenHash, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

export type Principal = { kind: 'session'; sessionId: string } | { kind: 'token' };

/** Authenticates any request: API call, event stream, preview asset or socket upgrade. */
export function authenticate(req: IncomingMessage): Principal | null {
  const session = sessionFromRequest(req);
  if (session) return { kind: 'session', sessionId: session.id };
  if (bearerOk(req)) return { kind: 'token' };
  return null;
}

export function expectedOrigins(req: IncomingMessage): string[] {
  const host = String(req.headers['x-forwarded-host'] && config.trustProxy ? req.headers['x-forwarded-host'] : req.headers.host ?? '');
  const origins = [`http://${host}`, `https://${host}`];
  if (config.publicOrigin) origins.push(config.publicOrigin.replace(/\/+$/, ''));
  return origins;
}

/** CSRF defence for state-changing requests made with a cookie. */
export function assertSameOriginWrite(req: IncomingMessage, principal: Principal): void {
  if (principal.kind === 'token') return;
  if (req.headers['x-workbench'] !== '1') {
    throw new HttpError(403, 'Missing X-Workbench header', 'csrf');
  }
  const origin = req.headers.origin;
  if (origin && !expectedOrigins(req).includes(origin)) {
    throw new HttpError(403, 'Cross-origin request refused', 'csrf');
  }
}

/* -------------------------------------------------------------- login flow */

const attempts = new Map<string, number[]>();
let globalFailures: number[] = [];

function clientAddress(req: IncomingMessage): string {
  if (config.trustProxy && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function checkRateLimit(address: string): void {
  const now = Date.now();
  const recent = (attempts.get(address) ?? []).filter((at) => now - at < 15 * 60_000);
  attempts.set(address, recent);
  globalFailures = globalFailures.filter((at) => now - at < 60 * 60_000);
  if (recent.length >= 5 || globalFailures.length >= 25) {
    throw new HttpError(429, 'Too many failed sign-in attempts. Wait 15 minutes.', 'rate_limited');
  }
}

export function login(req: IncomingMessage, res: ServerResponse, passphrase: string): void {
  const address = clientAddress(req);
  checkRateLimit(address);
  if (!ownerConfigured()) {
    throw new HttpError(409, 'No owner passphrase is set yet. In the server console type: workbench passphrase', 'not_configured');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0 || passphrase.length > 512 || !verifyPassphrase(passphrase)) {
    attempts.get(address)?.push(Date.now());
    globalFailures.push(Date.now());
    audit({ action: 'auth.login', outcome: 'denied', detail: { address } , actor: 'anonymous' });
    throw new HttpError(401, 'Wrong passphrase', 'bad_credentials');
  }
  attempts.delete(address);
  const raw = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  store()[sha256(raw)] = { createdAt: now, lastSeen: now, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200) };
  writeJsonFile(sessionsFile(), store());
  res.setHeader('Set-Cookie', cookieHeader(req, raw, Math.floor(IDLE_MS() / 1000)));
  audit({ action: 'auth.login', outcome: 'ok', detail: { address, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 120) } });
}

export function logout(req: IncomingMessage, res: ServerResponse): void {
  const session = sessionFromRequest(req);
  if (session) {
    delete store()[session.id];
    writeJsonFile(sessionsFile(), store());
  }
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
  audit({ action: 'auth.logout', outcome: 'ok' });
}

export function signOutEverywhere(): number {
  const count = Object.keys(store()).length;
  sessions = {};
  writeJsonFile(sessionsFile(), {});
  return count;
}

export function listSessions(currentId?: string) {
  return Object.entries(store()).map(([id, record]) => ({
    id: id.slice(0, 12),
    current: id === currentId,
    createdAt: new Date(record.createdAt).toISOString(),
    lastSeen: new Date(record.lastSeen).toISOString(),
    userAgent: record.userAgent,
  }));
}

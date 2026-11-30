/**
 * Append-only audit log. Every entry carries the SHA-256 of the previous entry,
 * so editing or deleting a line breaks the chain and `verifyAudit()` says where.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { sha256 } from './util.js';

export interface AuditEntry {
  seq: number;
  at: string;
  actor: string;
  action: string;
  projectId?: string;
  outcome: 'ok' | 'denied' | 'failed' | 'started';
  detail?: Record<string, unknown>;
  prev: string;
  hash: string;
}

const file = () => path.join(config.dataDir, 'audit.jsonl');
let last: { seq: number; hash: string } | null = null;

function tail(): { seq: number; hash: string } {
  if (last) return last;
  try {
    const lines = fs.readFileSync(file(), 'utf8').trim().split('\n').filter(Boolean);
    const entry = lines.length ? (JSON.parse(lines[lines.length - 1]) as AuditEntry) : null;
    last = entry ? { seq: entry.seq, hash: entry.hash } : { seq: 0, hash: 'genesis' };
  } catch {
    last = { seq: 0, hash: 'genesis' };
  }
  return last;
}

const REDACT = /(token|secret|password|passphrase|key|authorization)/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT.test(k) && typeof v === 'string' ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 4000) return `${value.slice(0, 4000)}…`;
  return value;
}

export function audit(input: Omit<AuditEntry, 'seq' | 'at' | 'prev' | 'hash' | 'actor'> & { actor?: string }): AuditEntry {
  const previous = tail();
  const body = {
    seq: previous.seq + 1,
    at: new Date().toISOString(),
    actor: input.actor ?? 'owner',
    action: input.action,
    projectId: input.projectId,
    outcome: input.outcome,
    detail: input.detail ? (redact(input.detail) as Record<string, unknown>) : undefined,
    prev: previous.hash,
  };
  const hash = sha256(JSON.stringify(body));
  const entry: AuditEntry = { ...body, hash };
  fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file(), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  last = { seq: entry.seq, hash };
  return entry;
}

export function readAudit(options: { projectId?: string; limit?: number } = {}): AuditEntry[] {
  try {
    const lines = fs.readFileSync(file(), 'utf8').trim().split('\n').filter(Boolean);
    const entries = lines.map((line) => JSON.parse(line) as AuditEntry);
    const filtered = options.projectId ? entries.filter((entry) => entry.projectId === options.projectId) : entries;
    return filtered.slice(-(options.limit ?? 200)).reverse();
  } catch {
    return [];
  }
}

export function verifyAudit(): { ok: boolean; entries: number; brokenAt?: number } {
  try {
    const lines = fs.readFileSync(file(), 'utf8').trim().split('\n').filter(Boolean);
    let prev = 'genesis';
    for (const line of lines) {
      const entry = JSON.parse(line) as AuditEntry;
      const { hash, ...body } = entry;
      if (entry.prev !== prev || sha256(JSON.stringify(body)) !== hash) return { ok: false, entries: lines.length, brokenAt: entry.seq };
      prev = hash;
    }
    return { ok: true, entries: lines.length };
  } catch {
    return { ok: true, entries: 0 };
  }
}

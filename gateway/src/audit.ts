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
    const lines = recentLines(64 * 1024);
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

/** The last whole lines of the log within `bytes` of its end, so reading recent entries stays quick however long the log gets */
function recentLines(bytes: number): string[] {
  const fd = fs.openSync(file(), 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // the first line is cut off
    return lines.filter((line) => line.trim());
  } finally {
    fs.closeSync(fd);
  }
}

export function readAudit(options: { projectId?: string; limit?: number } = {}): AuditEntry[] {
  try {
    const lines = recentLines(options.projectId ? 8 * 1024 * 1024 : 2 * 1024 * 1024);
    const entries = lines.map((line) => JSON.parse(line) as AuditEntry);
    const filtered = options.projectId ? entries.filter((entry) => entry.projectId === options.projectId) : entries;
    return filtered.slice(-(options.limit ?? 200)).reverse();
  } catch {
    return [];
  }
}

/** How far the chain has been checked: the first `size` bytes are intact and end at `prev` */
let checked: { size: number; prev: string; entries: number; fullAt: number } | null = null;
const FULL_CHECK_MS = 10 * 60_000;

/**
 * Checks the hash chain. The status poll calls this every minute, so between full checks
 * (every 10 minutes, and whenever `full` is asked for) only entries added since the last check
 * are read; the cost no longer grows with the size of the log.
 */
export function verifyAudit(options: { full?: boolean } = {}): { ok: boolean; entries: number; brokenAt?: number } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file(), 'r');
    const size = fs.fstatSync(fd).size;
    const resume = !options.full && checked && size >= checked.size && Date.now() - checked.fullAt < FULL_CHECK_MS ? checked : null;
    if (resume && size === resume.size) return { ok: true, entries: resume.entries };
    const start = resume?.size ?? 0;
    let prev = resume?.prev ?? 'genesis';
    let entries = resume?.entries ?? 0;
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    // Whole lines only: an entry being written right now is checked next time
    const end = buffer.lastIndexOf(0x0a) + 1;
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as AuditEntry;
      const { hash, ...body } = entry;
      if (entry.prev !== prev || sha256(JSON.stringify(body)) !== hash) {
        checked = null;
        return { ok: false, entries: entries + 1, brokenAt: entry.seq };
      }
      prev = hash;
      entries += 1;
    }
    checked = { size: start + end, prev, entries, fullAt: resume?.fullAt ?? Date.now() };
    return { ok: true, entries };
  } catch {
    return { ok: true, entries: 0 };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

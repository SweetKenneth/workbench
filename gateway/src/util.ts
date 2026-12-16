/**
 * Small shared helpers: HTTP responses and bodies, an atomic JSON store,
 * bounded child processes, and ids. No dependencies.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'error',
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function readBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request body is too large', 'too_large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson<T = Record<string, unknown>>(req: IncomingMessage, limit?: number): Promise<T> {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {} as T;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as T;
  } catch {
    throw new HttpError(400, 'Body must be a JSON object', 'bad_json');
  }
}

export function str(value: unknown, field: string, opts: { max?: number; optional?: boolean; pattern?: RegExp } = {}): string {
  if (value === undefined || value === null || value === '') {
    if (opts.optional) return '';
    throw new HttpError(400, `${field} is required`, 'invalid');
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be text`, 'invalid');
  const trimmed = value.trim();
  if (opts.max && trimmed.length > opts.max) throw new HttpError(400, `${field} is too long`, 'invalid');
  if (opts.pattern && !opts.pattern.test(trimmed)) throw new HttpError(400, `${field} is not valid`, 'invalid');
  return trimmed;
}

/** decodeURIComponent that never throws: malformed input (a stray % in a cookie or URL) comes back as is */
export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;

export const sha256 = (input: string | Buffer) => crypto.createHash('sha256').update(input).digest('hex');

/* --------------------------------------------------------------- JSON store */

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* ---------------------------------------------------------- child processes */

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxOutput?: number;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

/** Runs a command without a shell, with a hard timeout and bounded output. */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const maxOutput = options.maxOutput ?? 4 * 1024 * 1024;
  return new Promise((resolve) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    };
    const child = spawn(command, args, spawnOptions);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const kill = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs ?? 120_000);
    const pending = { stdout: '', stderr: '' };
    const feed = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (stream === 'stdout') {
        if (stdout.length < maxOutput) stdout += text;
      } else {
        stderr = (stderr + text).slice(-maxOutput);
      }
      if (options.onLine) {
        pending[stream] += text;
        const lines = pending[stream].split(/\r?\n/);
        pending[stream] = lines.pop() ?? '';
        for (const line of lines) options.onLine(line, stream);
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => feed('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => feed('stderr', chunk));
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (options.onLine) {
        if (pending.stdout) options.onLine(pending.stdout, 'stdout');
        if (pending.stderr) options.onLine(pending.stderr, 'stderr');
      }
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export function lastLines(text: string, count = 8): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').slice(-count).join('\n');
}

/** Absolute path that must stay inside root, or an HttpError. */
export function within(root: string, relative: string): string {
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new HttpError(400, 'Path escapes the project folder', 'bad_path');
  }
  return resolved;
}

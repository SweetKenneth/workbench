/**
 * Client for the patched Claudable engine on loopback.
 *
 * The gateway never forwards arbitrary paths: every engine call is made from a
 * named function or an allowlisted route, so engine endpoints that are unsafe for
 * existing repositories (GitHub push with force fallback, production Vercel
 * deploys, project deletion, plaintext token storage) are unreachable from the UI.
 */

import http from 'node:http';
import { config } from './config.js';
import { HttpError } from './util.js';

export interface EngineHealth {
  ok: boolean;
  patchLevel?: string;
  upstreamVersion?: string | null;
  projectsDir?: string;
  safeguards?: string[];
  error?: string;
  checkedAt: string;
}

let health: EngineHealth = { ok: false, error: 'not checked yet', checkedAt: new Date(0).toISOString() };

export function engineHealth(): EngineHealth {
  return health;
}

export async function checkEngine(): Promise<EngineHealth> {
  try {
    const res = await fetch(`${config.engineUrl}/api/workbench/health`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`engine answered ${res.status}`);
    const body = (await res.json()) as Omit<EngineHealth, 'ok' | 'checkedAt'>;
    if (body.patchLevel !== config.requiredPatchLevel) {
      health = { ok: false, ...body, error: `Engine patch level is ${body.patchLevel ?? 'missing'}, gateway needs ${config.requiredPatchLevel}. Run scripts/setup.sh.`, checkedAt: new Date().toISOString() };
    } else {
      health = { ok: true, ...body, checkedAt: new Date().toISOString() };
    }
  } catch (error) {
    health = {
      ok: false,
      error: `Engine unreachable at ${config.engineUrl}: ${error instanceof Error ? error.message : String(error)}`,
      checkedAt: new Date().toISOString(),
    };
  }
  return health;
}

export function requireEngine(): void {
  if (!health.ok) throw new HttpError(503, health.error ?? 'Engine is not ready', 'engine_unavailable');
}

/** Like requireEngine, but a stale "not ready" (the engine was still starting after an update) is checked again first */
export async function ensureEngine(): Promise<void> {
  if (!health.ok && Date.now() - Date.parse(health.checkedAt) > 2000) await checkEngine();
  requireEngine();
}

export async function engineRequest(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number; query?: Record<string, string | undefined> } = {},
): Promise<{ status: number; body: unknown }> {
  const url = new URL(`${config.engineUrl}${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });
  } catch (error) {
    void checkEngine();
    throw new HttpError(503, `Engine request failed: ${error instanceof Error ? error.message : String(error)}`, 'engine_unavailable');
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* plain text answer */
  }
  return { status: res.status, body };
}

/** Engine JSON with Claudable's { success, data, error } envelope removed. */
export async function engine<T = unknown>(
  path: string,
  init: Parameters<typeof engineRequest>[1] = {},
): Promise<T> {
  await ensureEngine();
  const { status, body } = await engineRequest(path, init);
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (status >= 400 || record?.success === false) {
    const message = String(record?.error ?? record?.message ?? `Engine returned ${status}`);
    throw new HttpError(status >= 400 ? status : 502, message, 'engine_error');
  }
  if (record && record.success === true && 'data' in record) return record.data as T;
  return body as T;
}

export interface EngineEvent {
  type: string;
  data?: Record<string, unknown>;
  error?: string;
}

/**
 * Follows the engine's SSE stream for a project and calls onEvent for each event.
 * Resolves when the stream ends or the signal aborts.
 */
export function followEngineEvents(projectId: string, onEvent: (event: EngineEvent, raw: string) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const url = new URL(`${config.engineUrl}/api/chat/${encodeURIComponent(projectId)}/stream`);
    const req = http.get(url, { headers: { Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve();
        return;
      }
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          try {
            onEvent(JSON.parse(data) as EngineEvent, data);
          } catch {
            /* ignore malformed event */
          }
        }
      });
      res.on('end', () => resolve());
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve());
    signal.addEventListener('abort', () => {
      req.destroy();
      resolve();
    });
  });
}

let inspectorScript: string | null = null;

export async function inspectorBridgeScript(): Promise<string> {
  if (inspectorScript) return inspectorScript;
  const { status, body } = await engineRequest('/api/workbench/inspector');
  if (status !== 200 || typeof body !== 'string') return '/* inspector unavailable */';
  inspectorScript = body;
  return body;
}

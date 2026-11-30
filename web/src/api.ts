// Thin client for the gateway API. Same origin, session cookie, X-Workbench on writes.

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string, readonly details?: unknown) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler;
}

export async function api<T = any>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-Workbench': '1' };
  if (body !== undefined && !(body instanceof Blob)) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
    body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
    signal: init.signal,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { error: text };
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/v1/auth/')) onUnauthorized();
    throw new ApiError(res.status, json?.error ?? `Request failed (${res.status})`, json?.code ?? 'error', json?.details);
  }
  return json as T;
}

export const get = <T = any>(path: string, signal?: AbortSignal) => api<T>('GET', path, undefined, { signal });
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const put = <T = any>(path: string, body: unknown = {}) => api<T>('PUT', path, body);
export const patch = <T = any>(path: string, body: unknown = {}) => api<T>('PATCH', path, body);
export const del = <T = any>(path: string) => api<T>('DELETE', path);

export interface StreamEvent {
  source: 'engine' | 'gateway';
  type: string;
  data: any;
  error?: string;
}

/** Project event stream (engine + gateway). Reconnects on its own. */
export function openProjectStream(projectId: string, onEvent: (event: StreamEvent) => void, onState?: (connected: boolean) => void): () => void {
  const source = new EventSource(`/api/v1/projects/${encodeURIComponent(projectId)}/events`, { withCredentials: true });
  const handle = (kind: 'engine' | 'gateway') => (message: MessageEvent) => {
    try {
      const parsed = JSON.parse(message.data);
      onEvent({ source: kind, type: parsed.type, data: parsed.data ?? {}, error: parsed.error });
    } catch {
      /* ignore */
    }
  };
  source.addEventListener('engine', handle('engine') as EventListener);
  source.addEventListener('gateway', handle('gateway') as EventListener);
  source.onopen = () => onState?.(true);
  source.onerror = () => onState?.(false);
  return () => source.close();
}

export async function pollJob(jobId: string, onUpdate?: (job: any) => void): Promise<any> {
  for (;;) {
    const job = await get(`/api/v1/jobs/${jobId}`);
    onUpdate?.(job);
    if (job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}

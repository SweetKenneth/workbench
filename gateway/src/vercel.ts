/**
 * Vercel through its REST API, with the owner's token kept server-side.
 *
 * Preview deployments build a pushed working branch from GitHub (GitHub stays the
 * source of truth). Production deployments exist only behind an explicit approval
 * and only for the repository's default branch, so production always ships what
 * was merged on GitHub, never an unreviewed workspace branch.
 */

import { getSecret } from './secrets.js';
import { HttpError } from './util.js';

const API = 'https://api.vercel.com';

export function vercelToken(): string | null {
  return getSecret('vercel.token');
}

function teamQuery(teamId: string | null): string {
  return teamId ? `teamId=${encodeURIComponent(teamId)}` : '';
}

async function vc<T>(path: string, init: { method?: string; body?: unknown; teamId?: string | null } = {}): Promise<T> {
  const token = vercelToken();
  if (!token) throw new HttpError(412, 'Connect Vercel first: add a token in Settings → Connections.', 'vercel_not_connected');
  const query = teamQuery(init.teamId ?? null);
  const url = `${API}${path}${query ? (path.includes('?') ? '&' : '?') + query : ''}`;
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const message = (body as { error?: { message?: string } } | null)?.error?.message ?? String(text).slice(0, 300);
    throw new HttpError(res.status === 403 || res.status === 401 ? 412 : res.status, `Vercel: ${message}`, 'vercel_error');
  }
  return body as T;
}

export interface VercelProject {
  id: string;
  name: string;
  framework: string | null;
  link?: { type?: string; repo?: string; org?: string; repoId?: number; productionBranch?: string };
}

export async function listVercelProjects(teamId: string | null, search = ''): Promise<VercelProject[]> {
  const result = await vc<{ projects: VercelProject[] }>(`/v9/projects?limit=100${search ? `&search=${encodeURIComponent(search)}` : ''}`, { teamId });
  return result.projects;
}

export async function getVercelProject(idOrName: string, teamId: string | null): Promise<VercelProject> {
  return vc<VercelProject>(`/v9/projects/${encodeURIComponent(idOrName)}`, { teamId });
}

export async function createVercelProject(name: string, fullName: string, framework: string | null, teamId: string | null): Promise<VercelProject> {
  return vc<VercelProject>('/v10/projects', {
    method: 'POST',
    teamId,
    body: { name, framework: framework ?? undefined, gitRepository: { type: 'github', repo: fullName } },
  });
}

export interface Deployment {
  id: string;
  url: string | null;
  state: string;
  target: string | null;
  ref: string | null;
  createdAt: number;
  inspectorUrl: string | null;
  errorMessage?: string | null;
}

type RawDeployment = {
  id?: string; uid?: string; url?: string; readyState?: string; state?: string; target?: string | null;
  meta?: Record<string, string>; createdAt?: number; created?: number; inspectorUrl?: string; errorMessage?: string;
};

const normalize = (d: RawDeployment): Deployment => ({
  id: String(d.id ?? d.uid),
  url: d.url ? `https://${d.url}` : null,
  state: String(d.readyState ?? d.state ?? 'UNKNOWN'),
  target: d.target ?? null,
  ref: d.meta?.githubCommitRef ?? null,
  createdAt: Number(d.createdAt ?? d.created ?? 0),
  inspectorUrl: d.inspectorUrl ?? null,
  errorMessage: d.errorMessage ?? null,
});

/** Deploys a branch that already exists on GitHub. No target means a preview deployment. */
export async function deployFromGit(project: { name: string; repoId: number }, ref: string, target: 'preview' | 'production', teamId: string | null): Promise<Deployment> {
  const body: Record<string, unknown> = {
    name: project.name,
    project: project.name,
    gitSource: { type: 'github', repoId: project.repoId, ref },
  };
  if (target === 'production') body.target = 'production';
  return normalize(await vc<RawDeployment>('/v13/deployments', { method: 'POST', teamId, body }));
}

export async function getDeployment(id: string, teamId: string | null): Promise<Deployment> {
  return normalize(await vc<RawDeployment>(`/v13/deployments/${encodeURIComponent(id)}`, { teamId }));
}

export async function listDeployments(projectId: string, teamId: string | null): Promise<Deployment[]> {
  const result = await vc<{ deployments: RawDeployment[] }>(`/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=20`, { teamId });
  return result.deployments.map(normalize);
}

export async function githubRepoId(fullName: string, token: string | null): Promise<number> {
  const res = await fetch(`https://api.github.com/repos/${fullName}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'workbench-gateway', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(res.status, `GitHub repository lookup failed (${res.status})`, 'github_error');
  return ((await res.json()) as { id: number }).id;
}

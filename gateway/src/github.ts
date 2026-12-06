/**
 * GitHub REST calls made with the owner's token (stored encrypted, server-side).
 * Fine-grained tokens limited to the repositories the workspace should touch are
 * the recommended setup; the gateway only lists what the token can see.
 */

import { getSecret } from './secrets.js';
import { HttpError } from './util.js';

const API = 'https://api.github.com';

export function githubToken(): string | null {
  return getSecret('github.token');
}

async function gh<T>(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  const token = init.token === undefined ? githubToken() : init.token;
  if (!token) throw new HttpError(412, 'Connect GitHub first: add a token in Settings → Connections.', 'github_not_connected');
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'workbench-gateway',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text.slice(0, 300);
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? message;
    } catch {
      /* keep text */
    }
    throw new HttpError(res.status === 401 ? 412 : res.status, `GitHub: ${message}`, 'github_error');
  }
  return (await res.json()) as T;
}

export interface RepoSummary {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  pushedAt: string | null;
  language: string | null;
  canPush: boolean;
  htmlUrl: string;
  cloneUrl: string;
}

type RawRepo = {
  full_name: string; name: string; owner: { login: string }; private: boolean; default_branch: string;
  description: string | null; pushed_at: string | null; language: string | null; html_url: string; clone_url: string;
  permissions?: { push?: boolean };
};

const toSummary = (repo: RawRepo): RepoSummary => ({
  fullName: repo.full_name,
  name: repo.name,
  owner: repo.owner.login,
  private: repo.private,
  defaultBranch: repo.default_branch,
  description: repo.description,
  pushedAt: repo.pushed_at,
  language: repo.language,
  canPush: repo.permissions?.push !== false,
  htmlUrl: repo.html_url,
  cloneUrl: repo.clone_url,
});

export async function githubUser(token?: string): Promise<{ login: string; name: string | null; id: number; email: string | null }> {
  return gh('/user', { token });
}

export async function listRepos(query = ''): Promise<RepoSummary[]> {
  const repos: RepoSummary[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await gh<RawRepo[]>(`/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`);
    repos.push(...batch.map(toSummary));
    if (batch.length < 100) break;
  }
  const q = query.trim().toLowerCase();
  return q ? repos.filter((repo) => repo.fullName.toLowerCase().includes(q) || (repo.description ?? '').toLowerCase().includes(q)) : repos;
}

export async function getRepo(fullName: string): Promise<RepoSummary> {
  return toSummary(await gh<RawRepo>(`/repos/${fullName}`));
}

export async function isBranchProtected(fullName: string, branch: string): Promise<boolean> {
  try {
    const result = await gh<{ protected?: boolean }>(`/repos/${fullName}/branches/${encodeURIComponent(branch)}`);
    return Boolean(result.protected);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

export async function openPullRequest(fullName: string, head: string, base: string, title: string, body: string): Promise<{ number: number; url: string }> {
  const existing = await gh<Array<{ number: number; html_url: string }>>(
    `/repos/${fullName}/pulls?state=open&head=${encodeURIComponent(`${fullName.split('/')[0]}:${head}`)}&base=${encodeURIComponent(base)}`,
  );
  if (existing.length > 0) return { number: existing[0].number, url: existing[0].html_url };
  const created = await gh<{ number: number; html_url: string }>(`/repos/${fullName}/pulls`, {
    method: 'POST',
    body: { title, head, base, body, draft: true },
  });
  return { number: created.number, url: created.html_url };
}

export const REPO_FULL_NAME = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** GitHub's own rule for repository names */
export const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Creates an empty repository under the signed-in account. The name is checked first so the
 * person hears "already taken" in plain words instead of GitHub's 422.
 */
export async function createRepository(input: { name: string; private: boolean; description?: string }): Promise<RepoSummary> {
  const user = await githubUser();
  const taken = await fetch(`${API}/repos/${user.login}/${input.name}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${githubToken()}`, 'User-Agent': 'workbench-gateway' },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (taken?.ok) throw new HttpError(409, `You already have a repository called ${user.login}/${input.name} on GitHub. Pick another name.`, 'repo_exists');
  try {
    const repo = await gh<RawRepo>('/user/repos', {
      method: 'POST',
      body: { name: input.name, private: input.private, description: input.description?.slice(0, 300) ?? '', auto_init: false, has_wiki: false },
    });
    return toSummary(repo);
  } catch (error) {
    const message = (error as Error).message;
    if (/name already exists/i.test(message)) throw new HttpError(409, `You already have a repository called ${user.login}/${input.name} on GitHub. Pick another name.`, 'repo_exists');
    if (/Resource not accessible|403/i.test(message) || (error as HttpError).status === 403) {
      throw new HttpError(403, 'Your GitHub token is not allowed to create repositories. Make a token with the "Administration: write" permission (fine-grained, All repositories) or the "repo" scope (classic), and save it in More > Connections.', 'github_forbidden');
    }
    throw error;
  }
}

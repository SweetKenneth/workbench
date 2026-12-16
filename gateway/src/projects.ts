/**
 * Projects: the engine's project records plus the gateway's own metadata for
 * repositories imported from GitHub (base branch, working branch, profile).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { profileProject, type ProjectProfile } from './detect.js';
import { engine, engineHealth, engineRequest } from './engine.js';
import { getRepo, githubToken, githubUser, REPO_FULL_NAME, type RepoSummary } from './github.js';
import { ensureIdentity, gitOk, newWorkingBranchName, BRANCH_NAME } from './git.js';
import { HttpError, readJsonFile, writeJsonFile } from './util.js';
import { deleteSecret, getSecret } from './secrets.js';

export interface ProjectSettings {
  agent: 'claude' | 'codex';
  model: string | null;
  effort: string | null;
  autoRepair: number;
}

export interface ProjectMeta {
  id: string;
  source: 'github' | 'engine';
  repo: Pick<RepoSummary, 'fullName' | 'defaultBranch' | 'htmlUrl' | 'private'> | null;
  baseBranch: string | null;
  importedAt: string | null;
  profile: ProjectProfile | null;
  settings: ProjectSettings;
  vercel: { projectId: string; projectName: string; teamId: string | null; linkedAt: string } | null;
  database: { targetUrl: string | null; configuredAt: string | null } | null;
  /** Where Send goes: straight to the base branch (default, like Lovable) or a working branch for a pull request */
  shipTo?: 'base' | 'branch';
  /**
   * How the project started. Imported repositories may also be edited in Lovable; created and
   * copied ones have a repository of their own that nothing else writes to.
   */
  origin?: ProjectOrigin;
  /** A Supabase project the owner connected as this app's own backend (made for it, or switched to) */
  ownBackend?: { url: string; ref: string | null; at: string } | null;
}

export interface ProjectOrigin {
  kind: 'imported' | 'created' | 'copied';
  /** For a copy: the repository it was copied from */
  from?: string | null;
  at: string;
}

export const isIndependent = (meta: Pick<ProjectMeta, 'origin'>) => meta.origin?.kind === 'created' || meta.origin?.kind === 'copied';

const metaDir = () => path.join(config.dataDir, 'projects');
const metaFile = (id: string) => path.join(metaDir(), `${id}.json`);
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;

export function assertProjectId(id: string): string {
  if (!PROJECT_ID.test(id)) throw new HttpError(400, 'Invalid project id', 'bad_project');
  return id;
}

const defaultSettings = (): ProjectSettings => ({ agent: 'claude', model: null, effort: null, autoRepair: config.autoRepairDefault });

export function readMeta(id: string): ProjectMeta {
  const stored = readJsonFile<ProjectMeta | null>(metaFile(assertProjectId(id)), null);
  return (
    stored ?? {
      id,
      source: 'engine',
      repo: null,
      baseBranch: null,
      importedAt: null,
      profile: null,
      settings: defaultSettings(),
      vercel: null,
      database: null,
    }
  );
}

export function writeMeta(meta: ProjectMeta): void {
  writeJsonFile(metaFile(meta.id), meta);
}

export function projectDir(id: string): string {
  const base = engineHealth().projectsDir;
  if (!base) throw new HttpError(503, 'Engine projects folder unknown', 'engine_unavailable');
  const dir = path.resolve(base, assertProjectId(id));
  if (!dir.startsWith(path.resolve(base) + path.sep)) throw new HttpError(400, 'Invalid project path', 'bad_project');
  // Older Claudable projects keep the app in a repo/ subfolder
  const nested = path.join(dir, 'repo');
  return fs.existsSync(path.join(nested, 'package.json')) && !fs.existsSync(path.join(dir, '.git')) ? nested : dir;
}

type EngineProject = Record<string, unknown> & { id: string; name: string };

export async function listProjects() {
  const projects = await engine<EngineProject[]>('/api/projects');
  return projects.map((project) => summarize(project, readMeta(project.id)));
}

export async function getProject(id: string) {
  const project = await engine<EngineProject>(`/api/projects/${assertProjectId(id)}`);
  return summarize(project, readMeta(id));
}

function summarize(project: EngineProject, meta: ProjectMeta) {
  return {
    id: project.id,
    name: project.name,
    description: (project.description as string | null) ?? null,
    lastActiveAt: (project.lastActiveAt as string) ?? (project.last_active_at as string) ?? null,
    createdAt: (project.createdAt as string) ?? (project.created_at as string) ?? null,
    preferredCli: (project.preferredCli as string) ?? (project.preferred_cli as string) ?? null,
    selectedModel: (project.selectedModel as string) ?? (project.selected_model as string) ?? null,
    previewUrl: (project.previewUrl as string) ?? null,
    source: meta.source,
    repo: meta.repo,
    baseBranch: meta.baseBranch,
    profile: meta.profile,
    settings: meta.settings,
    vercel: meta.vercel,
    importedAt: meta.importedAt,
    origin: meta.origin ?? (meta.source === 'github' ? { kind: 'imported' as const, from: null, at: meta.importedAt ?? '' } : null),
    independent: isIndependent(meta),
    ownBackend: meta.ownBackend ?? null,
  };
}

function newProjectId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  return `${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

/** Repository facts from the remote itself, for a non-GitHub git host (tests, self-hosted). */
async function localRepoInfo(fullName: string): Promise<RepoSummary> {
  const url = `${config.gitHost}/${fullName}.git`;
  const head = await gitOk(config.dataDir, ['ls-remote', '--symref', url, 'HEAD'], { timeoutMs: 60_000 });
  const match = /ref: refs\/heads\/(\S+)\s+HEAD/.exec(head);
  if (!match) throw new HttpError(404, `No default branch found at ${url}`, 'repo_not_found');
  const [owner, name] = fullName.split('/');
  return { fullName, name, owner, private: true, defaultBranch: match[1], description: null, pushedAt: null, language: null, canPush: true, htmlUrl: url, cloneUrl: url };
}

async function publicRepoInfo(fullName: string): Promise<RepoSummary> {
  const res = await fetch(`https://api.github.com/repos/${fullName}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'workbench-gateway' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(404, `GitHub repository ${fullName} was not found (or it is private and GitHub is not connected).`, 'repo_not_found');
  const repo = (await res.json()) as { full_name: string; name: string; owner: { login: string }; private: boolean; default_branch: string; description: string | null; pushed_at: string | null; language: string | null; html_url: string; clone_url: string };
  return {
    fullName: repo.full_name,
    name: repo.name,
    owner: repo.owner.login,
    private: repo.private,
    defaultBranch: repo.default_branch,
    description: repo.description,
    pushedAt: repo.pushed_at,
    language: repo.language,
    canPush: false,
    htmlUrl: repo.html_url,
    cloneUrl: repo.clone_url,
  };
}

/**
 * Imports a GitHub repository as a workspace project:
 * clone with full history (blobs fetched lazily), mark it imported in .git/config,
 * create a working branch from the chosen base, and profile it. The engine never
 * scaffolds or restructures it.
 */
export async function importRepository(
  input: { fullName: string; baseBranch?: string; agent?: 'claude' | 'codex'; origin?: Omit<ProjectOrigin, 'at'>; description?: string; settings?: Partial<ProjectSettings> },
  log: (line: string) => void,
): Promise<ReturnType<typeof summarize>> {
  if (!REPO_FULL_NAME.test(input.fullName)) throw new HttpError(400, 'Repository must look like owner/name', 'invalid');
  const token = githubToken();
  const onGitHub = config.gitHost === 'https://github.com';
  const repo = !onGitHub ? await localRepoInfo(input.fullName) : token ? await getRepo(input.fullName) : await publicRepoInfo(input.fullName);
  const base = input.baseBranch || repo.defaultBranch;
  if (!BRANCH_NAME.test(base)) throw new HttpError(400, 'Invalid base branch', 'invalid');
  log(`Repository ${repo.fullName} (${repo.private ? 'private' : 'public'}), base branch ${base}`);

  const id = newProjectId(repo.name);
  const agent = input.agent ?? 'claude';
  await engine('/api/projects', { method: 'POST', body: { project_id: id, name: repo.name, preferredCli: agent, description: input.description ?? `Imported from ${repo.fullName}` } });
  const dir = projectDir(id);
  try {
    if (fs.readdirSync(dir).length > 0) throw new HttpError(409, 'Engine project folder is not empty', 'not_empty');
    log('Cloning with full history (file contents download on demand)…');
    const cloneUrl = `${config.gitHost}/${repo.fullName}.git`;
    await gitOk(dir, ['clone', '--filter=blob:none', '--no-tags', '--branch', base, cloneUrl, '.'], {
      token,
      timeoutMs: 15 * 60_000,
      onLine: (line) => line.trim() && log(line.trim()),
    });
    await gitOk(dir, ['config', '--local', 'workbench.imported', 'true']);
    await gitOk(dir, ['config', '--local', 'workbench.repo', repo.fullName]);
    await gitOk(dir, ['config', '--local', 'workbench.base', base]);
    await gitOk(dir, ['config', '--local', 'push.autoSetupRemote', 'true']);

    let name = config.gitAuthorName;
    let email = config.gitAuthorEmail;
    if ((!name || !email) && token) {
      try {
        const user = await githubUser();
        name = name || user.name || user.login;
        email = email || `${user.id}+${user.login}@users.noreply.github.com`;
      } catch {
        /* identity stays as configured */
      }
    }
    await ensureIdentity(dir, name || 'Workbench', email || 'workbench@localhost');

    const profile = profileProject(dir);
    if (profile.previewScript) await gitOk(dir, ['config', '--local', 'workbench.previewScript', profile.previewScript]);
    const branch = newWorkingBranchName('session');
    await gitOk(dir, ['checkout', '-q', '-b', branch]);
    log(`Ready: your own copy, started from GitHub's latest ${base}. Nothing goes to GitHub until you tap Send on the Ship screen.`);
    log(`Detected: ${profile.frameworks.join(', ') || profile.framework}; package manager ${profile.packageManager}${profile.supabase ? '; Supabase backend' : ''}${profile.lovable ? '; built with Lovable' : ''}`);
    for (const note of profile.notes) log(`Note: ${note}`);

    const meta: ProjectMeta = {
      id,
      source: 'github',
      repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch, htmlUrl: repo.htmlUrl, private: repo.private },
      baseBranch: base,
      importedAt: new Date().toISOString(),
      profile,
      settings: { ...defaultSettings(), ...input.settings, agent },
      vercel: null,
      database: null,
      origin: { kind: input.origin?.kind ?? 'imported', from: input.origin?.from ?? null, at: new Date().toISOString() },
    };
    writeMeta(meta);
    return await getProject(id);
  } catch (error) {
    log('Import failed; removing the partial workspace.');
    await engineRequest(`/api/projects/${id}`, { method: 'DELETE' }).catch(() => undefined);
    throw error;
  }
}

export async function startWorkingBranch(id: string, label: string): Promise<{ branch: string; from: string }> {
  const meta = readMeta(id);
  const dir = projectDir(id);
  const base = meta.baseBranch;
  if (!base) throw new HttpError(409, 'This project has no base branch (it was not imported from GitHub).', 'no_base');
  const status = await gitOk(dir, ['status', '--porcelain']);
  if (status) throw new HttpError(409, 'There are uncommitted changes. Let the current run finish, or restore a checkpoint first.', 'dirty');
  const token = getSecret('github.token');
  await gitOk(dir, ['fetch', '--quiet', 'origin', `${base}:refs/remotes/origin/${base}`], { token, timeoutMs: 180_000 });
  const branch = newWorkingBranchName(label);
  await gitOk(dir, ['checkout', '-q', '-b', branch, `origin/${base}`]);
  return { branch, from: `origin/${base}` };
}

export function refreshProfile(id: string): ProjectProfile {
  const meta = readMeta(id);
  const profile = profileProject(projectDir(id));
  writeMeta({ ...meta, profile });
  return profile;
}

/* ------------------------------------------------------------------- removal */

export interface RemovalResult {
  removed: string;
  name: string;
  /** Where saved database copies were moved, when they were kept */
  databaseCopiesKeptAt: string | null;
}

/**
 * Removes a project from Command Handler: its workspace folder, chat history, runs, images and
 * settings. The GitHub repository is never touched. Saved database copies (FAILSAFE captures
 * and dumps) may be the only backup of a database, so by default they are moved aside to
 * data/removed/ instead of deleted.
 */
export async function removeProject(id: string, options: { keepDatabaseCopies: boolean }): Promise<RemovalResult> {
  const meta = readMeta(id);
  const name = meta.repo?.fullName ?? id;
  const engineBase = engineHealth().projectsDir;

  await engine(`/api/projects/${id}/preview/stop`, { method: 'POST' }).catch(() => undefined);
  // The engine deletes its folder and records; if it no longer knows the project, delete the folder here
  await engine(`/api/projects/${id}`, { method: 'DELETE', timeoutMs: 120_000 }).catch(() => undefined);
  if (engineBase) {
    const dir = path.resolve(engineBase, assertProjectId(id));
    if (dir.startsWith(path.resolve(engineBase) + path.sep) && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }

  const data = (...parts: string[]) => path.join(config.dataDir, ...parts);
  for (const target of [data('projects', `${id}.json`), data('runs', `${id}.jsonl`), data('images', id)]) {
    fs.rmSync(target, { recursive: true, force: true });
  }

  let keptAt: string | null = null;
  const copies = [data('capture', id), data('db-sources', id)].filter((target) => fs.existsSync(target));
  if (copies.length && options.keepDatabaseCopies) {
    keptAt = data('removed', `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(keptAt, { recursive: true, mode: 0o700 });
    for (const target of copies) fs.renameSync(target, path.join(keptAt, path.basename(path.dirname(target))));
  } else {
    for (const target of copies) fs.rmSync(target, { recursive: true, force: true });
    for (const key of ['serviceKey', 'dbUrl']) deleteSecret(`db.${id}.${key}`);
    for (const key of ['secrets', 'vault', 'oldKeys']) deleteSecret(`capture.${id}.${key}`);
  }
  return { removed: id, name, databaseCopiesKeptAt: keptAt };
}

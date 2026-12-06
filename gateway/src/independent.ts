/**
 * Projects that stand on their own, with no tie to Lovable:
 *
 *  - New project: a repository of its own on GitHub, started from the Command Handler starter
 *    (Vite, React, TypeScript, Tailwind, laid out the way Lovable lays out projects), with an
 *    optional Supabase backend you own: one you already have, or a new one made for it.
 *  - Copy and continue: a new repository holding a project's full history and exactly what you
 *    have now (unsent and unsaved work included). The original repository is never written to,
 *    so Lovable keeps working on it.
 *  - Point the code at your Supabase: the app's .env, Supabase client and config are switched to
 *    a Supabase project you own and committed, so the preview, builds and deploys use it.
 *
 * Nothing here ever force-pushes, deletes a repository, or writes to a repository other than the
 * new one.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { audit } from './audit.js';
import { engine } from './engine.js';
import { ensureIdentity, git, gitOk } from './git.js';
import { createRepository, githubToken, githubUser, REPO_NAME, type RepoSummary } from './github.js';
import { importRepository, isIndependent, projectDir, readMeta, refreshProfile, writeMeta, type ProjectSettings } from './projects.js';
import { getSecret } from './secrets.js';
import { setTarget } from './database.js';
import { HttpError } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** dist/src/ at run time, src/ when read by tests through dist */
const TEMPLATE_DIR = [path.resolve(here, '../../templates/vite-react'), path.resolve(here, '../templates/vite-react')].find((dir) => fs.existsSync(dir)) ?? path.resolve(here, '../../templates/vite-react');

const onGitHub = () => config.gitHost === 'https://github.com';
const managementApi = () => (process.env.WORKBENCH_SUPABASE_API_URL || 'https://api.supabase.com').replace(/\/+$/, '');
const tmpRoot = () => {
  const dir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

/* --------------------------------------------------------------- names */

export function slugFor(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'my-app';
}

/** A display name and the repository name made from it, both checked */
export function checkNames(input: { name?: unknown; repoName?: unknown }): { name: string; repoName: string } {
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new HttpError(400, 'Give the project a name.', 'invalid');
  if (name.length > 80) throw new HttpError(400, 'Keep the name under 80 characters.', 'invalid');
  const repoName = String(input.repoName ?? '').trim() || slugFor(name);
  if (!REPO_NAME.test(repoName) || /^\.+$/.test(repoName) || repoName.endsWith('.git')) {
    throw new HttpError(400, 'Repository names can use letters, numbers, dashes, dots and underscores, up to 100 characters.', 'invalid');
  }
  return { name, repoName };
}

/* ---------------------------------------------------- repository hosting */

interface NewRepo { fullName: string; pushUrl: string; summary: RepoSummary | null; reused: boolean }

async function localOwner(): Promise<string> {
  return process.env.WORKBENCH_LOCAL_GIT_OWNER || 'me';
}

/**
 * Makes the empty repository the new project goes into. If one with that name already exists and
 * is empty (a previous attempt stopped half way), it is reused; one with anything in it never is.
 */
async function makeRepository(repoName: string, isPrivate: boolean, description: string, log: (line: string) => void): Promise<NewRepo> {
  if (!onGitHub()) {
    const owner = await localOwner();
    const fullName = `${owner}/${repoName}`;
    const root = config.gitHost.replace(/^file:\/\//, '');
    const bare = path.join(root, owner, `${repoName}.git`);
    if (fs.existsSync(bare)) {
      const heads = await gitOk(bare, ['for-each-ref', '--count=1', 'refs/heads']).catch(() => 'x');
      if (heads) throw new HttpError(409, `There is already a repository called ${fullName}. Pick another name.`, 'repo_exists');
      log(`Using the empty repository ${fullName} left by an earlier attempt.`);
      return { fullName, pushUrl: `${config.gitHost}/${fullName}.git`, summary: null, reused: true };
    }
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    await gitOk(path.dirname(bare), ['init', '-q', '--bare', '-b', 'main', bare]);
    log(`Created the repository ${fullName}.`);
    return { fullName, pushUrl: `${config.gitHost}/${fullName}.git`, summary: null, reused: false };
  }
  if (!githubToken()) throw new HttpError(412, 'Connect GitHub first (More > Connections), so the new repository can be made under your account.', 'github_not_connected');
  try {
    const summary = await createRepository({ name: repoName, private: isPrivate, description });
    log(`Created ${isPrivate ? 'private' : 'public'} repository ${summary.fullName} on GitHub.`);
    return { fullName: summary.fullName, pushUrl: `${config.gitHost}/${summary.fullName}.git`, summary, reused: false };
  } catch (error) {
    if ((error as HttpError).code !== 'repo_exists') throw error;
    const user = await githubUser();
    const fullName = `${user.login}/${repoName}`;
    const heads = await git(config.dataDir, ['ls-remote', '--heads', `${config.gitHost}/${fullName}.git`], { token: githubToken(), timeoutMs: 60_000 });
    if (heads.code !== 0 || heads.stdout.trim()) throw error;
    log(`Using the empty repository ${fullName} left by an earlier attempt.`);
    return { fullName, pushUrl: `${config.gitHost}/${fullName}.git`, summary: null, reused: true };
  }
}

/* -------------------------------------------------------------- Supabase */

export interface BackendKeys {
  url: string;
  /** Publishable (or legacy anon) key: safe in the browser, written into .env */
  publishableKey: string;
  ref: string | null;
}

const SUPABASE_URL = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/;

export function refOf(url: string): string | null {
  return SUPABASE_URL.exec(url)?.[1] ?? null;
}

function jwtRole(key: string): string | null {
  const parts = key.split('.');
  if (parts.length !== 3) return null;
  try {
    return String(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role ?? '') || null;
  } catch {
    return null;
  }
}

/** Checks a pasted Supabase address and browser key, refusing secret keys outright */
export async function checkBackend(input: { url?: unknown; key?: unknown }): Promise<BackendKeys> {
  let url = String(input.url ?? '').trim().replace(/\/+$/, '');
  const key = String(input.key ?? '').replace(/[​-‍⁠﻿]/g, '').trim();
  if (/^[a-z0-9]{20}$/.test(url)) url = `https://${url}.supabase.co`;
  if (!/^https?:\/\/[^\s/]+$/.test(url)) throw new HttpError(400, 'The Supabase address looks like https://abcdefghijklmnopqrst.supabase.co (Project Settings > Data API).', 'invalid');
  // Test hook: a local stand-in on loopback, only when explicitly enabled (same as Database > Target)
  const localTest = process.env.WORKBENCH_TEST_ALLOW_LOCAL_DB === '1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(url);
  if (!localTest && !url.startsWith('https://')) throw new HttpError(400, 'The Supabase address must start with https://', 'invalid');
  if (!key) throw new HttpError(400, 'Paste the publishable key (it starts with sb_publishable_) or the legacy anon key.', 'invalid');
  if (/^sb_secret_/.test(key) || jwtRole(key) === 'service_role') {
    throw new HttpError(400, 'That is a secret key. It can do anything to your database, so it must never go into the app. Use the publishable key (sb_publishable_...) or the anon key instead.', 'secret_key');
  }
  if (!/^sb_publishable_[A-Za-z0-9_-]{10,}$/.test(key) && jwtRole(key) !== 'anon') {
    throw new HttpError(400, 'That is not a Supabase browser key. Copy the publishable key (sb_publishable_...) or the anon key from Project Settings > API Keys.', 'invalid');
  }
  const res = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res) throw new HttpError(502, `Couldn't reach ${url}. Check the address, and that the project isn't paused.`, 'unreachable');
  if (res.status === 401 || res.status === 403) throw new HttpError(400, `Supabase refused that key for ${url}. It may belong to a different project.`, 'refused');
  if (!res.ok) throw new HttpError(502, `Supabase answered ${res.status} for ${url}. If the project was just created or unpaused, wait a minute and try again.`, 'unreachable');
  return { url, publishableKey: key, ref: refOf(url) };
}

async function management<T>(pathName: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: T }> {
  const token = getSecret('supabase.accessToken');
  if (!token) throw new HttpError(412, 'Add your Supabase access token first (Database > Target, from supabase.com/dashboard/account/tokens).', 'no_access_token');
  const res = await fetch(`${managementApi()}${pathName}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  }).catch((error) => {
    throw new HttpError(502, `Couldn't reach Supabase (${(error as Error).message}).`, 'unreachable');
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { message: text.slice(0, 200) };
  }
  return { status: res.status, json: json as T };
}

function supabaseReason(json: unknown, status: number): string {
  const body = json as { message?: string; error?: string } | null;
  return String(body?.message ?? body?.error ?? `HTTP ${status}`).replace(/\s+/g, ' ').slice(0, 200);
}

export interface CreatedBackend extends BackendKeys { serviceKey: string | null; dbUrl: string; organization: string; region: string | null }

/** Makes a new Supabase project in your organization and waits until its keys are ready */
export async function createSupabaseProject(name: string, log: (line: string) => void, opts: { organization?: string; waitMs?: number } = {}): Promise<CreatedBackend> {
  const orgs = await management<Array<{ id: string; slug?: string; name: string }>>('/v1/organizations');
  if (orgs.status === 401) throw new HttpError(412, 'Supabase refused your access token. Make a new one at supabase.com/dashboard/account/tokens and save it in Database > Target.', 'supabase_refused');
  if (orgs.status !== 200 || !Array.isArray(orgs.json)) throw new HttpError(502, `Supabase: ${supabaseReason(orgs.json, orgs.status)}`, 'supabase_error');
  if (!orgs.json.length) throw new HttpError(409, 'Your Supabase account has no organization yet. Make one at supabase.com/dashboard, then try again.', 'no_org');
  const org = orgs.json.find((entry) => (entry.slug ?? entry.id) === opts.organization) ?? orgs.json[0];
  const slug = org.slug ?? org.id;
  const dbPass = crypto.randomBytes(24).toString('base64url');
  log(`Making a Supabase project called "${name}" in ${org.name}…`);
  const created = await management<{ ref?: string; id?: string; region?: string; status?: string }>('/v1/projects', {
    method: 'POST',
    body: { name: name.slice(0, 64), organization_slug: slug, db_pass: dbPass },
  });
  if (created.status === 402 || /limit|maximum|free.*project|upgrade/i.test(supabaseReason(created.json, created.status)) && created.status >= 400) {
    throw new HttpError(402, `Supabase won't make another project on this plan (it said: ${supabaseReason(created.json, created.status)}). The free plan allows 2 active projects: pause one you don't use in the Supabase dashboard, or connect an existing project instead.`, 'supabase_limit');
  }
  if (created.status === 401 || created.status === 403) throw new HttpError(412, `Supabase refused to make a project with this access token (it said: ${supabaseReason(created.json, created.status)}).`, 'supabase_refused');
  const ref = created.json?.ref ?? created.json?.id;
  if (created.status >= 300 || !ref) throw new HttpError(502, `Supabase couldn't make the project (it said: ${supabaseReason(created.json, created.status)}).`, 'supabase_error');
  log(`Supabase project ${ref} made${created.json.region ? ` in ${created.json.region}` : ''}. Waiting for it to start (usually 1 to 3 minutes)…`);

  const deadline = Date.now() + (opts.waitMs ?? 6 * 60_000);
  let status = created.json.status ?? 'COMING_UP';
  let region = created.json.region ?? null;
  while (status !== 'ACTIVE_HEALTHY') {
    if (/FAILED|REMOVED|GOING_DOWN/.test(status)) throw new HttpError(502, `The new Supabase project ${ref} stopped starting (${status}). Check it in the Supabase dashboard.`, 'supabase_error');
    if (Date.now() > deadline) throw new HttpError(504, `The new Supabase project ${ref} is still starting. It will finish on its own; connect it with "Use an existing project" in a few minutes.`, 'supabase_slow');
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.WORKBENCH_SUPABASE_POLL_MS || 5000)));
    const project = await management<{ status?: string; region?: string }>(`/v1/projects/${ref}`);
    if (project.status === 200) {
      status = project.json?.status ?? status;
      region = project.json?.region ?? region;
    }
  }
  const keys = await management<Array<{ api_key: string | null; type: string | null; name: string }>>(`/v1/projects/${ref}/api-keys?reveal=true`);
  if (keys.status !== 200 || !Array.isArray(keys.json)) throw new HttpError(502, `Supabase didn't hand over the new project's keys (it said: ${supabaseReason(keys.json, keys.status)}).`, 'supabase_error');
  const pick = (test: (entry: { type: string | null; name: string }) => boolean) => keys.json.find((entry) => entry.api_key && test(entry))?.api_key ?? null;
  const publishableKey = pick((entry) => entry.type === 'publishable') ?? pick((entry) => entry.name === 'anon');
  const serviceKey = pick((entry) => entry.type === 'secret') ?? pick((entry) => entry.name === 'service_role');
  if (!publishableKey) throw new HttpError(502, 'The new Supabase project has no publishable or anon key yet. Open it in the Supabase dashboard once, then connect it with "Use an existing project".', 'supabase_error');
  log('Supabase project is up and its keys are ready.');
  return {
    url: `https://${ref}.supabase.co`,
    publishableKey,
    serviceKey,
    ref,
    dbUrl: `postgresql://postgres:${encodeURIComponent(dbPass)}@db.${ref}.supabase.co:5432/postgres`,
    organization: org.name,
    region,
  };
}

/* -------------------------------------------------------------- template */

function escapeFor(file: string, value: string): string {
  if (/\.(html)$/.test(file)) return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  if (/\.(tsx?|jsx?|json)$/.test(file)) return JSON.stringify(value).slice(1, -1);
  return value;
}

function copyTemplate(from: string, to: string, values: Record<string, string>) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const targetName = entry.name === 'gitignore' ? '.gitignore' : entry.name;
    const target = path.join(to, targetName);
    if (entry.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      copyTemplate(source, target, values);
      continue;
    }
    let text = fs.readFileSync(source, 'utf8');
    for (const [key, value] of Object.entries(values)) text = text.split(`{{${key}}}`).join(escapeFor(targetName, value));
    fs.writeFileSync(target, text);
  }
}

const CLIENT_TS = `import { createClient } from "@supabase/supabase-js";

// The address and publishable key come from .env. Both are safe in the browser;
// row level security on every table decides what each visitor can read and change.
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SUPABASE_PUBLISHABLE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    storage: localStorage,
    persistSession: true,
    autoRefreshToken: true,
  },
});
`;

function envText(backend: BackendKeys, existing = ''): string {
  const wanted: Record<string, string> = {
    VITE_SUPABASE_URL: backend.url,
    VITE_SUPABASE_PUBLISHABLE_KEY: backend.publishableKey,
    ...(backend.ref ? { VITE_SUPABASE_PROJECT_ID: backend.ref } : {}),
  };
  const lines = existing ? existing.replace(/\r\n/g, '\n').split('\n') : [];
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line);
    if (!match) return line;
    const name = match[1];
    if (name in wanted) {
      seen.add(name);
      return `${name}="${wanted[name]}"`;
    }
    // Lovable's older name for the same key
    if (name === 'VITE_SUPABASE_ANON_KEY') return `${name}="${backend.publishableKey}"`;
    return line;
  });
  for (const [name, value] of Object.entries(wanted)) if (!seen.has(name)) out.push(`${name}="${value}"`);
  return `${out.filter((line, index, all) => !(line === '' && index === all.length - 1)).join('\n')}\n`;
}

function writeBackendFiles(root: string, backend: BackendKeys) {
  fs.writeFileSync(path.join(root, '.env'), envText(backend));
  fs.mkdirSync(path.join(root, 'src/integrations/supabase'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/integrations/supabase/client.ts'), CLIENT_TS);
  if (backend.ref) {
    fs.mkdirSync(path.join(root, 'supabase/migrations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'supabase/config.toml'), `project_id = "${backend.ref}"\n`);
    fs.writeFileSync(path.join(root, 'supabase/migrations/.gitkeep'), '');
  }
}

async function identityFor(dir: string) {
  let name = config.gitAuthorName;
  let email = config.gitAuthorEmail;
  if ((!name || !email) && onGitHub() && githubToken()) {
    try {
      const user = await githubUser();
      name = name || user.name || user.login;
      email = email || `${user.id}+${user.login}@users.noreply.github.com`;
    } catch {
      /* fall back below */
    }
  }
  await ensureIdentity(dir, name || 'Command Handler', email || 'command-handler@localhost');
}

/* ----------------------------------------------------------- new project */

export type BackendChoice = { mode: 'none' } | { mode: 'existing'; url: string; key: string } | { mode: 'create'; organization?: string };

export async function createProject(
  input: { name: string; repoName?: string; private?: boolean; backend?: BackendChoice; agent?: 'claude' | 'codex' },
  log: (line: string) => void,
) {
  const { name, repoName } = checkNames(input);
  const isPrivate = input.private !== false;
  const choice: BackendChoice = input.backend ?? { mode: 'none' };

  // Check the backend before anything is made, so a bad key costs nothing
  let backend: (BackendKeys & Partial<CreatedBackend>) | null = null;
  if (choice.mode === 'existing') {
    log('Checking your Supabase project…');
    backend = await checkBackend(choice);
    log(`Supabase project ${backend.ref ?? backend.url} answered.`);
  }

  const repo = await makeRepository(repoName, isPrivate, `${name}, made in Command Handler`, log);

  const warnings: string[] = [];
  if (choice.mode === 'create') {
    try {
      backend = await createSupabaseProject(name, log, { organization: choice.organization });
    } catch (error) {
      warnings.push(`No backend yet: ${(error as Error).message}`);
      log(`Supabase: ${(error as Error).message} The project is made without a backend; connect one later in Database.`);
    }
  }

  const work = fs.mkdtempSync(path.join(tmpRoot(), 'new-'));
  try {
    log('Writing the starter: Vite, React, TypeScript and Tailwind, laid out like a Lovable project…');
    copyTemplate(TEMPLATE_DIR, work, { NAME: name, SLUG: slugFor(repoName) });
    if (backend) writeBackendFiles(work, backend);
    await gitOk(work, ['init', '-q', '-b', 'main']);
    await identityFor(work);
    await gitOk(work, ['add', '-A']);
    await gitOk(work, ['commit', '-q', '-m', `Start ${name}${backend ? ' with its Supabase backend' : ''}`]);
    log(`Sending the first commit to ${repo.fullName}…`);
    await gitOk(work, ['push', '-q', repo.pushUrl, 'HEAD:refs/heads/main'], { token: onGitHub() ? githubToken() : null, timeoutMs: 180_000 });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  const project = await importRepository(
    { fullName: repo.fullName, baseBranch: 'main', agent: input.agent, origin: { kind: 'created', from: null }, description: `${name}, made in Command Handler` },
    log,
  );
  if (backend) {
    writeMeta({ ...readMeta(project.id), ownBackend: { url: backend.url, ref: backend.ref, at: new Date().toISOString() } });
  }
  if (backend && 'serviceKey' in backend && backend.dbUrl) {
    setTarget(project.id, { url: backend.url, serviceKey: backend.serviceKey ?? undefined, dbUrl: backend.dbUrl });
    log('Saved the new Supabase project as this project\'s database target.');
  }
  await engine(`/api/projects/${project.id}`, { method: 'PUT', body: { name } }).catch(() => undefined);
  audit({ action: 'project.create', outcome: 'ok', projectId: project.id, detail: { repo: repo.fullName, private: isPrivate, backend: backend ? backend.ref ?? 'custom' : null, reusedRepo: repo.reused } });
  log(`Ready. ${repo.fullName} is yours alone; Send goes to its main branch.`);
  return { ...project, name, warnings };
}

/* ------------------------------------------------------ copy and continue */

/**
 * A commit holding the working folder exactly as it is (tracked changes and new files, not
 * ignored ones), made without touching the project's branch, index or files.
 */
async function snapshotCommit(dir: string): Promise<{ commit: string; unsaved: number }> {
  const head = await gitOk(dir, ['rev-parse', 'HEAD']);
  const changes = (await gitOk(dir, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean);
  if (!changes.length) return { commit: head, unsaved: 0 };
  const tempIndex = path.join(tmpRoot(), `index-${crypto.randomBytes(6).toString('hex')}`);
  try {
    const env = { GIT_INDEX_FILE: tempIndex };
    const withIndex = async (args: string[]) => {
      const { run } = await import('./util.js');
      const result = await run('git', args, { cwd: dir, env: { ...process.env, ...env }, timeoutMs: 120_000 });
      if (result.code !== 0) throw new HttpError(500, `git ${args[0]} failed: ${result.stderr.trim().slice(-400)}`, 'git_failed');
      return result.stdout.trim();
    };
    await withIndex(['read-tree', 'HEAD']);
    await withIndex(['add', '-A']);
    const tree = await withIndex(['write-tree']);
    const commit = await gitOk(dir, ['commit-tree', tree, '-p', head, '-m', `Work in progress when this copy was made (${changes.length} file${changes.length === 1 ? '' : 's'})`]);
    return { commit, unsaved: changes.length };
  } finally {
    fs.rmSync(tempIndex, { force: true });
  }
}

export async function copyProject(
  input: { projectId?: string; fullName?: string; name: string; repoName?: string; private?: boolean },
  log: (line: string) => void,
) {
  const { name, repoName } = checkNames(input);
  const isPrivate = input.private !== false;
  const token = onGitHub() ? githubToken() : null;
  let sourceName = input.fullName ?? null;
  let settings: Partial<ProjectSettings> | undefined;
  let instructions: string | null = null;
  let agent: 'claude' | 'codex' | undefined;
  let sourceDir: string | null = null;

  if (input.projectId) {
    const meta = readMeta(input.projectId);
    sourceName = meta.repo?.fullName ?? input.projectId;
    settings = { model: meta.settings.model, effort: meta.settings.effort, autoRepair: meta.settings.autoRepair };
    agent = meta.settings.agent;
    sourceDir = projectDir(input.projectId);
    const known = await engine<{ customInstructions?: string }>(`/api/projects/${input.projectId}/instructions`).catch(() => null);
    instructions = known?.customInstructions?.trim() || null;
  } else if (!sourceName) {
    throw new HttpError(400, 'Choose what to copy.', 'invalid');
  }

  const repo = await makeRepository(repoName, isPrivate, `${name}, copied from ${sourceName} in Command Handler`, log);

  let unsaved = 0;
  if (sourceDir) {
    const snap = await snapshotCommit(sourceDir);
    unsaved = snap.unsaved;
    log(unsaved ? `Including ${unsaved} unsaved file${unsaved === 1 ? '' : 's'} (the original project is left exactly as it is).` : 'Copying what you have now, including anything not yet sent.');
    log(`Sending the full history to ${repo.fullName}. File versions not yet on this server are fetched first, so a big project can take a few minutes…`);
    await gitOk(sourceDir, ['push', '-q', '--no-verify', repo.pushUrl, `${snap.commit}:refs/heads/main`], { token, timeoutMs: 30 * 60_000 });
  } else {
    const work = fs.mkdtempSync(path.join(tmpRoot(), 'copy-'));
    try {
      log(`Downloading ${sourceName} with its full history…`);
      await gitOk(work, ['clone', '-q', '--bare', '--single-branch', '--no-tags', `${config.gitHost}/${sourceName}.git`, '.'], { token, timeoutMs: 30 * 60_000 });
      log(`Sending it to ${repo.fullName}…`);
      await gitOk(work, ['push', '-q', '--no-verify', repo.pushUrl, 'HEAD:refs/heads/main'], { token, timeoutMs: 30 * 60_000 });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  const project = await importRepository(
    { fullName: repo.fullName, baseBranch: 'main', agent, origin: { kind: 'copied', from: sourceName }, description: `${name}, copied from ${sourceName}`, settings },
    log,
  );
  await engine(`/api/projects/${project.id}`, { method: 'PUT', body: { name } }).catch(() => undefined);
  if (instructions) await engine(`/api/projects/${project.id}/instructions`, { method: 'PUT', body: { customInstructions: instructions } }).catch(() => undefined);
  const supabase = project.profile?.supabase ? ' It still talks to the same backend as the original until you move it (Database).' : '';
  audit({ action: 'project.copy', outcome: 'ok', projectId: project.id, detail: { from: sourceName, repo: repo.fullName, unsaved, private: isPrivate } });
  log(`Ready. ${repo.fullName} is yours alone and ${sourceName} was not changed.${supabase}`);
  return { ...project, name, unsavedIncluded: unsaved };
}

/* --------------------------------------- point the code at your Supabase */

const LOVABLE_ONLY: Array<[RegExp, string]> = [
  [/@lovable\.dev\/cloud-auth-js|lovable\.auth\./, 'Sign-in with Google or Apple goes through Lovable (@lovable.dev/cloud-auth-js). Switch it to supabase.auth.signInWithOAuth with your own Google or Apple keys.'],
  [/ai\.gateway\.lovable\.dev|LOVABLE_API_KEY/, 'AI features call Lovable\'s AI gateway with LOVABLE_API_KEY. Point them at your own AI provider and key.'],
];

/** Text files in the repository that mention `needle` (tracked files only) */
async function filesMentioning(dir: string, needle: string): Promise<string[]> {
  const result = await git(dir, ['grep', '-l', '-I', '-F', '-e', needle, '--', '.', ':!*.lock', ':!package-lock.json', ':!bun.lockb']);
  return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : [];
}

function readEnvValue(dir: string, names: string[]): string | null {
  for (const file of ['.env', '.env.local', '.env.production']) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*["']?([^"'\s#]*)/.exec(line);
      if (match && names.includes(match[1]) && match[2]) return match[2];
    }
  }
  return null;
}

/** The Supabase address and browser key the code uses now */
export function currentBackend(dir: string): { url: string | null; key: string | null } {
  let url = readEnvValue(dir, ['VITE_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL']);
  let key = readEnvValue(dir, ['VITE_SUPABASE_PUBLISHABLE_KEY', 'VITE_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY']);
  const client = path.join(dir, 'src/integrations/supabase/client.ts');
  if (fs.existsSync(client)) {
    const text = fs.readFileSync(client, 'utf8');
    url = url ?? /SUPABASE_URL\s*=\s*["'`](https:\/\/[^"'`]+)["'`]/.exec(text)?.[1] ?? null;
    key = key ?? /SUPABASE_(?:PUBLISHABLE|ANON)_KEY\s*=\s*["'`]([^"'`]+)["'`]/.exec(text)?.[1] ?? null;
  }
  return { url, key };
}

export async function repointPlan(projectId: string) {
  const meta = readMeta(projectId);
  const dir = projectDir(projectId);
  const current = currentBackend(dir);
  const warnings: string[] = [];
  for (const [pattern, message] of LOVABLE_ONLY) {
    const hits = await git(dir, ['grep', '-l', '-I', '-E', '-e', pattern.source, '--', '.', ':!package-lock.json']);
    if (hits.code === 0 && hits.stdout.trim()) warnings.push(message);
  }
  return {
    independent: isIndependent(meta),
    current,
    /** Typed to confirm when the repository is shared with Lovable */
    phrase: isIndependent(meta) ? 'use my supabase' : 'disconnect lovable backend',
    warnings,
  };
}

/**
 * Switches the app's code to a Supabase project you own and commits it: .env (address, browser
 * key, project id), the Supabase client and supabase/config.toml, and any file that has the old
 * address or key written into it (stored image links in code, for example).
 */
export async function repointToOwnSupabase(projectId: string, input: { url?: unknown; key?: unknown; confirm?: unknown }, log: (line: string) => void = () => undefined) {
  const dir = projectDir(projectId);
  const plan = await repointPlan(projectId);
  const typed = String(input.confirm ?? '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (typed !== plan.phrase) {
    throw new HttpError(428, plan.independent
      ? `Type "${plan.phrase}" to switch this app's code to your Supabase project.`
      : `This repository is shared with Lovable. Switching its code means the app Lovable builds stops using Lovable's backend. Type "${plan.phrase}" if that is what you want, or use Copy and continue to make an independent copy first.`, 'confirm_required');
  }
  const backend = await checkBackend(input);
  const status = await gitOk(dir, ['status', '--porcelain']);
  if (status) throw new HttpError(409, 'There are unsaved changes in this project. Let the current run finish, or Send first, then switch the backend.', 'dirty');

  const changed = new Set<string>();
  const old = plan.current;
  // 1. .env
  const envPath = path.join(dir, '.env');
  const before = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const after = envText(backend, before);
  if (after !== before) {
    fs.writeFileSync(envPath, after);
    changed.add('.env');
  }
  // 2. config.toml project id
  const toml = path.join(dir, 'supabase/config.toml');
  if (backend.ref && fs.existsSync(toml)) {
    const text = fs.readFileSync(toml, 'utf8');
    const next = /^project_id\s*=/m.test(text) ? text.replace(/^project_id\s*=.*$/m, `project_id = "${backend.ref}"`) : `project_id = "${backend.ref}"\n${text}`;
    if (next !== text) {
      fs.writeFileSync(toml, next);
      changed.add('supabase/config.toml');
    }
  }
  // 3. The old address and key wherever they are written into tracked files
  const swaps: Array<[string, string]> = [];
  if (old.url && old.url.replace(/\/+$/, '') !== backend.url) swaps.push([old.url.replace(/\/+$/, ''), backend.url]);
  const oldRef = old.url ? refOf(old.url.replace(/\/+$/, '')) : null;
  if (oldRef && backend.ref && oldRef !== backend.ref) swaps.push([`${oldRef}.supabase.co`, `${backend.ref}.supabase.co`], [`"${oldRef}"`, `"${backend.ref}"`]);
  if (old.key && old.key !== backend.publishableKey) swaps.push([old.key, backend.publishableKey]);
  for (const [from] of swaps) {
    for (const file of await filesMentioning(dir, from)) {
      const full = path.join(dir, file);
      let text = fs.readFileSync(full, 'utf8');
      const original = text;
      for (const [a, b] of swaps) text = text.split(a).join(b);
      if (text !== original) {
        fs.writeFileSync(full, text);
        changed.add(file);
      }
    }
  }
  if (!changed.size) return { changed: [], commit: null, backend: { url: backend.url, ref: backend.ref }, warnings: plan.warnings };
  await gitOk(dir, ['add', '--', ...changed]);
  await gitOk(dir, ['commit', '-q', '-m', `Use my own Supabase project${backend.ref ? ` (${backend.ref})` : ''}`]);
  const commit = await gitOk(dir, ['rev-parse', '--short', 'HEAD']);
  writeMeta({ ...readMeta(projectId), ownBackend: { url: backend.url, ref: backend.ref, at: new Date().toISOString() } });
  refreshProfile(projectId);
  log(`Switched ${changed.size} file${changed.size === 1 ? '' : 's'} to ${backend.url}.`);
  audit({ action: 'project.backend.repoint', outcome: 'ok', projectId, detail: { to: backend.ref ?? backend.url, from: oldRef, files: [...changed], independent: plan.independent } });
  return { changed: [...changed], commit, backend: { url: backend.url, ref: backend.ref }, warnings: plan.warnings };
}

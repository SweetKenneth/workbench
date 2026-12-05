/**
 * Command Handler updates from the app.
 *
 * The installer sets up a root-owned job (scripts/self-update.sh, run by workbench-update.service)
 * that pulls the source and runs the installer. The app's only part is to drop a signal file
 * that systemd watches; it can't choose what runs. Progress comes back through
 * /var/lib/workbench-update, which root writes and this service can only read.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { git } from './git.js';
import { githubToken } from './github.js';
import { HttpError } from './util.js';

const stateDir = () => process.env.WORKBENCH_UPDATE_STATE_DIR || '/var/lib/workbench-update';
const requestFile = () => process.env.WORKBENCH_UPDATE_REQUEST || path.join(config.repoRoot, 'data', 'update', 'request');

export interface VersionInfo { commit: string; short: string; subject: string; date: string }
export interface UpdateStatus {
  /** The installer set up one-tap updates on this server */
  enabled: boolean;
  current: VersionInfo | null;
  latest: (VersionInfo & { behind: number; changes: Array<{ short: string; subject: string; date: string }> }) | null;
  latestError: string | null;
  job: { phase: 'requested' | 'downloading' | 'installing' | 'done' | 'failed'; message: string; at: string; startedAt: string | null; from: string | null; to: string | null } | null;
  log: string[];
}

export function updatesEnabled(): boolean {
  return process.env.WORKBENCH_SELF_UPDATE === '1' && fs.existsSync(path.dirname(requestFile()));
}

async function currentVersion(): Promise<VersionInfo | null> {
  const result = await git(config.repoRoot, ['log', '-1', '--format=%H%n%h%n%s%n%cI']);
  if (result.code !== 0) return null;
  const [commit, short, subject, date] = result.stdout.trim().split('\n');
  return commit ? { commit, short, subject: subject ?? '', date: date ?? '' } : null;
}

async function sourceRepo(): Promise<string | null> {
  const result = await git(config.repoRoot, ['remote', 'get-url', 'origin']);
  const match = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(result.stdout.trim());
  return match ? match[1] : null;
}

let latestCache: { at: number; for: string; value: UpdateStatus['latest']; error: string | null } | null = null;

async function latestVersion(current: VersionInfo | null, refresh: boolean): Promise<{ value: UpdateStatus['latest']; error: string | null }> {
  if (!current) return { value: null, error: 'This copy has no git history to compare.' };
  if (!refresh && latestCache && latestCache.for === current.commit && Date.now() - latestCache.at < 10 * 60_000) return latestCache;
  const repo = await sourceRepo();
  if (!repo) return { value: null, error: 'Could not tell which GitHub repository this copy came from.' };
  const branch = process.env.WORKBENCH_UPDATE_BRANCH || 'main';
  const token = githubToken();
  const url = `https://api.github.com/repos/${repo}/compare/${current.commit}...${encodeURIComponent(branch)}`;
  const ask = (withToken: boolean) => fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'command-handler', ...(withToken && token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  try {
    let res = await ask(true);
    // The Command Handler repository is public: a token GitHub rejects shouldn't block the check
    if (token && (res.status === 401 || res.status === 403)) res = await ask(false);
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const body = (await res.json()) as { ahead_by?: number; commits?: Array<{ sha: string; commit: { message: string; committer?: { date?: string } } }> };
    const commits = body.commits ?? [];
    const head = commits[commits.length - 1];
    const value = {
      commit: head?.sha ?? current.commit,
      short: (head?.sha ?? current.commit).slice(0, 7),
      subject: head ? head.commit.message.split('\n')[0] : current.subject,
      date: head?.commit.committer?.date ?? current.date,
      behind: body.ahead_by ?? 0,
      changes: commits.slice(-30).reverse().map((item) => ({ short: item.sha.slice(0, 7), subject: item.commit.message.split('\n')[0].slice(0, 160), date: item.commit.committer?.date ?? '' })),
    };
    latestCache = { at: Date.now(), for: current.commit, value, error: null };
    return latestCache;
  } catch (error) {
    return { value: null, error: `Could not check GitHub for updates: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function readJob(): UpdateStatus['job'] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir(), 'status.json'), 'utf8')) as Record<string, unknown>;
    const phase = String(raw.phase ?? '');
    if (!['downloading', 'installing', 'done', 'failed'].includes(phase)) return null;
    const text = (value: unknown) => (typeof value === 'string' && value ? value.slice(0, 300) : null);
    return { phase: phase as 'downloading', message: text(raw.message) ?? '', at: text(raw.at) ?? '', startedAt: text(raw.startedAt), from: text(raw.from), to: text(raw.to) };
  } catch {
    return null;
  }
}

function readLog(lines = 40): string[] {
  try {
    const text = fs.readFileSync(path.join(stateDir(), 'update.log'), 'utf8');
    return text
      .replace(/\u001b\[[0-9;]*m/g, '')
      .replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '***')
      .replace(/https:\/\/[^@\s]+@/g, 'https://***@')
      .split('\n')
      .filter((line) => line.trim())
      .slice(-lines)
      .map((line) => line.slice(0, 300));
  } catch {
    return [];
  }
}

export async function updateStatus(refresh = false): Promise<UpdateStatus> {
  const enabled = updatesEnabled();
  const current = await currentVersion();
  const latest = await latestVersion(current, refresh);
  let job = readJob();
  if (fs.existsSync(requestFile()) && (!job || job.phase === 'done' || job.phase === 'failed')) {
    job = { phase: 'requested', message: 'Waiting for the server to start the update', at: new Date().toISOString(), startedAt: null, from: current?.short ?? null, to: null };
  }
  return { enabled, current, latest: latest.value, latestError: latest.error, job, log: job && job.phase !== 'done' ? readLog() : [] };
}

export function updateRunning(status: UpdateStatus): boolean {
  if (!status.job) return false;
  if (status.job.phase === 'requested') return true;
  // A job that reported progress in the last two hours is still going
  return (status.job.phase === 'downloading' || status.job.phase === 'installing') && Date.now() - Date.parse(status.job.at) < 2 * 3600_000;
}

/** Drops the signal file that systemd watches. Nothing in it is read or run. */
export function requestUpdate(): void {
  if (!updatesEnabled()) throw new HttpError(409, 'Updates from the app are not set up on this server yet. Run the installer once from the console (docs/SERVER.md).', 'updates_off');
  const file = requestFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${new Date().toISOString()}\n`, { mode: 0o600 });
}

/**
 * Git operations the gateway performs on imported repositories.
 *
 * Rules enforced here, not in the UI:
 *  - credentials reach git through GIT_ASKPASS from the environment, never in a
 *    URL, an argument or .git/config;
 *  - every push is a plain fast-forward push; there is no force option anywhere in
 *    this file, so nothing on GitHub is ever overwritten;
 *  - Send to <base> (pushHeadToBase) is the only push to the base branch, and it
 *    happens only after the owner approves it; pushes for pull requests
 *    (pushWorkingBranch) only ever go to working branches, never to protected ones.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { HttpError, lastLines, run, type RunResult } from './util.js';
import { clearIfStale, inTurn, isLockError, isWriter, lockPathFrom, STILL_LOCKED } from './gitlock.js';

const askpassPath = path.join(os.tmpdir(), `workbench-askpass-${process.getuid?.() ?? 'u'}.sh`);

function ensureAskpass(): string {
  const script = '#!/bin/sh\ncase "$1" in\n  Username*) printf "%s" "${WB_GIT_USER:-x-access-token}" ;;\n  *) printf "%s" "$WB_GIT_TOKEN" ;;\nesac\n';
  if (!fs.existsSync(askpassPath) || fs.readFileSync(askpassPath, 'utf8') !== script) {
    fs.writeFileSync(askpassPath, script, { mode: 0o700 });
  }
  return askpassPath;
}

function gitEnv(token?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    // status and diff skip the index lock, so a look at the repository never blocks a change to it
    GIT_OPTIONAL_LOCKS: '0',
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    NO_PROXY: process.env.NO_PROXY,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
  };
  if (token) {
    env.GIT_ASKPASS = ensureAskpass();
    env.WB_GIT_TOKEN = token;
  }
  return env;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function runGit(cwd: string, args: string[], opts: { token?: string | null; timeoutMs?: number; onLine?: (line: string) => void }): Promise<RunResult> {
  // core.fsmonitor in a repository's config would run a program on every status check; it is never needed here
  const base = ['-c', 'core.fsmonitor=false', ...(opts.token ? ['-c', 'credential.helper=', '-c', 'core.askPass='] : [])];
  // core.askPass is cleared so GIT_ASKPASS from the environment wins
  return run('git', [...base, ...args], {
    cwd,
    env: gitEnv(opts.token),
    timeoutMs: opts.timeoutMs ?? 120_000,
    onLine: opts.onLine ? (line) => opts.onLine!(line) : undefined,
  });
}

/** How long a command waits for another git process in the same project before giving up */
const LOCK_WAIT_MS = Number(process.env.WORKBENCH_GIT_LOCK_WAIT_MS || 20_000);

export type GitResult = RunResult & { locked?: boolean };

/**
 * Runs git. Commands that change the repository take turns per project, and a lock file left
 * behind by an interrupted git is cleared (only when no git is running there) and the command
 * retried. A command that fails on a lock did nothing, so retrying it is safe.
 */
export async function git(cwd: string, args: string[], opts: { token?: string | null; timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<GitResult> {
  const attempt = async (): Promise<GitResult> => {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let result: GitResult = await runGit(cwd, args, opts);
    while (result.code !== 0 && isLockError(`${result.stderr}\n${result.stdout}`)) {
      if (Date.now() > deadline) return { ...result, locked: true };
      const lock = lockPathFrom(result.stderr, cwd);
      const workTree = lock && lock.includes(`${path.sep}.git${path.sep}`) ? lock.slice(0, lock.indexOf(`${path.sep}.git${path.sep}`)) : cwd;
      if (!(lock && clearIfStale(lock, workTree))) await sleep(400);
      result = await runGit(cwd, args, opts);
    }
    return result;
  };
  return isWriter(args) ? inTurn(cwd, attempt) : attempt();
}

export async function gitOk(cwd: string, args: string[], opts: Parameters<typeof git>[2] = {}): Promise<string> {
  const result = await git(cwd, args, opts);
  if (result.code !== 0) {
    if (result.locked) throw new HttpError(409, STILL_LOCKED, 'git_busy');
    const detail = lastLines(result.stderr || result.stdout, 6).replace(/https:\/\/[^@\s]+@/g, 'https://***@');
    throw new HttpError(result.timedOut ? 504 : 500, `git ${args[0]} failed${result.timedOut ? ' (timed out)' : ''}: ${detail}`, 'git_failed');
  }
  return result.stdout.trim();
}

export const BRANCH_NAME = /^(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,120}$/;

export function isProtectedBranch(branch: string, defaultBranch: string | null, extraProtected: string[] = []): boolean {
  const lower = branch.toLowerCase();
  if (defaultBranch && branch === defaultBranch) return true;
  if (extraProtected.includes(branch)) return true;
  return config.protectedBranches.some((name) => lower === name || lower.startsWith(`${name}/`));
}

export function slugForBranch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'change';
}

export function newWorkingBranchName(label: string): string {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');
  // A short random suffix keeps two sessions started in the same minute from sharing a branch
  return `${config.workingBranchPrefix}${stamp}-${slugForBranch(label)}-${crypto.randomBytes(2).toString('hex')}`;
}

export async function currentBranch(cwd: string): Promise<string> {
  return gitOk(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

export async function headSha(cwd: string): Promise<string | null> {
  const result = await git(cwd, ['rev-parse', 'HEAD']);
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Changed and new files from `git status --porcelain`. Read untrimmed: the first line's leading space is part of the format */
export async function looseFiles(cwd: string): Promise<string[]> {
  const result = await git(cwd, ['status', '--porcelain', '--untracked-files=all']);
  if (result.code !== 0) throw new HttpError(500, `git status failed: ${lastLines(result.stderr, 2)}`, 'git_failed');
  return result.stdout.split('\n').filter((line) => line.length > 3).map((line) => line.slice(3).replace(/^"(.*)"$/, '$1'));
}

export interface BranchStatus {
  branch: string;
  head: string | null;
  base: string | null;
  baseSha: string | null;
  mergeBase: string | null;
  ahead: number;
  behind: number;
  uncommitted: string[];
  upstream: string | null;
  unpushed: number | null;
  isProtected: boolean;
}

export async function branchStatus(cwd: string, baseBranch: string | null, defaultBranch: string | null): Promise<BranchStatus> {
  const branch = await currentBranch(cwd);
  const head = await headSha(cwd);
  const uncommitted = await looseFiles(cwd);
  let baseSha: string | null = null;
  let mergeBase: string | null = null;
  let ahead = 0;
  let behind = 0;
  if (baseBranch) {
    const ref = (await git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`])).code === 0 ? `origin/${baseBranch}` : baseBranch;
    const resolved = await git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    if (resolved.code === 0) {
      baseSha = resolved.stdout.trim();
      const mb = await git(cwd, ['merge-base', 'HEAD', ref]);
      mergeBase = mb.code === 0 ? mb.stdout.trim() : null;
      const counts = await git(cwd, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
      if (counts.code === 0) {
        const [left, right] = counts.stdout.trim().split(/\s+/).map(Number);
        behind = left;
        ahead = right;
      }
    }
  }
  const upstreamResult = await git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = upstreamResult.code === 0 ? upstreamResult.stdout.trim() : null;
  let unpushed: number | null = null;
  if (upstream) {
    const count = await git(cwd, ['rev-list', '--count', `${upstream}..HEAD`]);
    unpushed = count.code === 0 ? Number(count.stdout.trim()) : null;
  }
  return {
    branch,
    head,
    base: baseBranch,
    baseSha,
    mergeBase,
    ahead,
    behind,
    uncommitted,
    upstream,
    unpushed,
    isProtected: isProtectedBranch(branch, defaultBranch),
  };
}

export async function diffAgainst(cwd: string, ref: string, maxChars = 400_000): Promise<{ diff: string; truncated: boolean; files: Array<{ path: string; status: string; additions: number; deletions: number }> }> {
  const numstat = await gitOk(cwd, ['diff', '--numstat', '--no-renames', ref]);
  const nameStatus = await gitOk(cwd, ['diff', '--name-status', '--no-renames', ref]);
  const statusByPath = new Map(nameStatus.split('\n').filter(Boolean).map((line) => {
    const [status, ...rest] = line.split('\t');
    return [rest.join('\t'), status] as const;
  }));
  const files = numstat
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [add, del, ...rest] = line.split('\t');
      const file = rest.join('\t');
      return { path: file, status: statusByPath.get(file) ?? 'M', additions: Number(add) || 0, deletions: Number(del) || 0 };
    });
  const raw = await gitOk(cwd, ['diff', '--no-color', '--unified=3', '--no-renames', ref]);
  return { diff: raw.length > maxChars ? raw.slice(0, maxChars) : raw, truncated: raw.length > maxChars, files };
}

export async function ensureIdentity(cwd: string, name: string, email: string): Promise<void> {
  if (name) await gitOk(cwd, ['config', '--local', 'user.name', name]);
  if (email) await gitOk(cwd, ['config', '--local', 'user.email', email]);
}

export async function commitAll(cwd: string, message: string): Promise<string | null> {
  const status = await gitOk(cwd, ['status', '--porcelain']);
  if (!status) return null;
  await gitOk(cwd, ['add', '-A']);
  await gitOk(cwd, ['commit', '-q', '-m', message]);
  return headSha(cwd);
}

/**
 * Pushes the current working branch to origin. Refuses protected branches and
 * never forces: a non-fast-forward rejection is returned to the owner as is.
 */
export async function pushWorkingBranch(cwd: string, defaultBranch: string | null, token: string | null, extraProtected: string[], onLine?: (line: string) => void): Promise<{ branch: string; head: string | null; output: string }> {
  const branch = await currentBranch(cwd);
  if (branch === 'HEAD') throw new HttpError(409, 'Detached HEAD cannot be pushed', 'detached');
  if (!BRANCH_NAME.test(branch)) throw new HttpError(409, `Unsafe branch name: ${branch}`, 'bad_branch');
  if (isProtectedBranch(branch, defaultBranch, extraProtected)) {
    throw new HttpError(403, `"${branch}" is a protected branch. The workspace only pushes working branches.`, 'protected_branch');
  }
  if (!branch.startsWith(config.workingBranchPrefix)) {
    throw new HttpError(403, `Only branches starting with "${config.workingBranchPrefix}" are pushed from the workspace.`, 'not_working_branch');
  }
  const result = await git(cwd, ['push', '--porcelain', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { token, timeoutMs: 180_000, onLine });
  const output = lastLines(`${result.stdout}\n${result.stderr}`, 12).replace(/https:\/\/[^@\s]+@/g, 'https://***@');
  if (result.code !== 0) {
    const rejected = /rejected|non-fast-forward|fetch first/i.test(output);
    throw new HttpError(
      409,
      // git's own output is already in the job log line by line; the message stays readable
      rejected
        ? `GitHub has newer commits on ${branch} than this workspace. Nothing was overwritten. Start a new working branch and push that.`
        : `Push failed: ${output.split('\n').filter((line) => /error|fatal|denied|not found|could not/i.test(line)).slice(-2).join(' ') || output.split('\n').slice(-1)[0]} (full output in Logs)`,
      rejected ? 'push_rejected' : 'push_failed',
    );
  }
  return { branch, head: await headSha(cwd), output };
}

/* ------------------------------------------------------------ sync with GitHub */

/** Lockfiles are rewritten by installs on both sides; on a conflict GitHub's copy wins and the next install settles it */
const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

const scrub = (text: string) => text.replace(/https:\/\/[^@\s]+@/g, 'https://***@');

/** Commits anything left uncommitted (often a lockfile the preview's install rewrote) so nothing blocks a pull or push */
export async function saveLooseChanges(cwd: string, message: string): Promise<string[]> {
  await assertNoMerge(cwd);
  const files = await looseFiles(cwd);
  if (!files.length) return [];
  await gitOk(cwd, ['add', '-A']);
  await gitOk(cwd, ['commit', '-q', '--no-verify', '-m', message]);
  return files;
}

export async function fetchBase(cwd: string, base: string, token: string | null, timeoutMs = 180_000): Promise<void> {
  await gitOk(cwd, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], { token, timeoutMs });
}

export interface MergeResult {
  merged: number;
  fastForward: boolean;
  head: string | null;
  lockfilesTakenFromGitHub: string[];
  packagesChanged: boolean;
}

/**
 * Brings origin/<base> into the current branch. Fast-forwards when it can, otherwise makes a
 * merge commit (history is never rewritten: checkpoints point at these commits). Lockfile-only
 * conflicts take GitHub's copy. Any other conflict is aborted, leaving the workspace exactly as
 * it was, and reported with the file list.
 */
export async function mergeBase(cwd: string, base: string, log: (line: string) => void = () => {}): Promise<MergeResult> {
  const ref = `origin/${base}`;
  const counts = await gitOk(cwd, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
  const behind = Number(counts.split(/\s+/)[0]) || 0;
  const before = await headSha(cwd);
  if (behind === 0) return { merged: 0, fastForward: false, head: before, lockfilesTakenFromGitHub: [], packagesChanged: false };
  const changed = await gitOk(cwd, ['diff', '--name-only', `HEAD...${ref}`]);
  const packagesChanged = changed.split('\n').some((file) => /(^|\/)package\.json$/.test(file));
  const result = await git(cwd, ['merge', '--no-edit', '-m', `Get latest from GitHub (${base})`, ref], { timeoutMs: 120_000 });
  if (result.code === 0) {
    const after = await headSha(cwd);
    const parents = await gitOk(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD']);
    log(`Brought in ${behind} ${behind === 1 ? 'change' : 'changes'} from ${base}.`);
    return { merged: behind, fastForward: parents.split(' ').length === 2 && after !== before, head: after, lockfilesTakenFromGitHub: [], packagesChanged };
  }
  const conflicted = (await git(cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
  if (conflicted.length && conflicted.every((file) => LOCKFILES.test(file))) {
    await gitOk(cwd, ['checkout', '--theirs', '--', ...conflicted]);
    await gitOk(cwd, ['add', '--', ...conflicted]);
    await gitOk(cwd, ['commit', '-q', '--no-verify', '--no-edit']);
    log(`Brought in ${behind} changes from ${base}. Used GitHub's ${conflicted.join(', ')}.`);
    return { merged: behind, fastForward: false, head: await headSha(cwd), lockfilesTakenFromGitHub: conflicted, packagesChanged: true };
  }
  await git(cwd, ['merge', '--abort']);
  if (conflicted.length) {
    throw new HttpError(
      409,
      `GitHub and this workspace both changed ${conflicted.length === 1 ? conflicted[0] : `${conflicted.length} of the same files`}. Nothing was changed. Pick how to combine them on the Ship screen.`,
      'merge_conflict',
      { files: conflicted.slice(0, 50) },
    );
  }
  throw new HttpError(409, `Could not bring in the latest from ${base}: ${scrub(lastLines(result.stderr || result.stdout, 2))}`, 'merge_failed');
}

/**
 * Sends the current commit straight to <base> on GitHub. Plain push only: if GitHub moved on in
 * the meantime the push is refused and nothing is overwritten (the caller merges and tries again).
 */
export async function pushHeadToBase(cwd: string, base: string, token: string | null, onLine?: (line: string) => void): Promise<{ ok: true } | { ok: false; reason: 'moved' | 'protected' | 'denied' | 'failed'; message: string }> {
  if (!BRANCH_NAME.test(base)) throw new HttpError(409, `Unsafe branch name: ${base}`, 'bad_branch');
  const result = await git(cwd, ['push', '--porcelain', 'origin', `HEAD:refs/heads/${base}`], { token, timeoutMs: 180_000, onLine });
  if (result.code === 0) return { ok: true };
  const output = scrub(lastLines(`${result.stdout}\n${result.stderr}`, 12));
  if (/protected branch|GH006|required status check|pull request/i.test(output)) return { ok: false, reason: 'protected', message: output };
  // Checked before "rejected": a refused token can show up as "remote rejected" too
  if (/Permission to .* denied|returned error: 403|Authentication failed|could not read Username|Write access to repository not granted/i.test(output)) return { ok: false, reason: 'denied', message: output };
  if (/rejected|non-fast-forward|fetch first/i.test(output)) return { ok: false, reason: 'moved', message: output };
  return { ok: false, reason: 'failed', message: output.split('\n').filter((line) => /error|fatal|denied|not found|could not/i.test(line)).slice(-2).join(' ') || output.split('\n').slice(-1)[0] };
}

/** Files still in an unfinished merge, or null when no merge is underway */
export async function mergeInProgress(cwd: string): Promise<string[] | null> {
  const mergeHead = await git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mergeHead.code !== 0) return null;
  const unmerged = (await git(cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
  return unmerged;
}

export async function assertNoMerge(cwd: string): Promise<void> {
  if (await mergeInProgress(cwd)) {
    throw new HttpError(409, 'Combining with GitHub is still in progress. Let the agent finish it, or cancel it on the Ship screen.', 'merging');
  }
}

/**
 * Starts bringing in origin/<base> and, if files conflict, leaves the conflict marks in place for
 * the agent to combine (lockfiles take GitHub's copy). Returns the files left to combine; an empty
 * list means the merge already finished on its own.
 */
export async function startMergeForAgent(cwd: string, base: string): Promise<{ files: string[]; merged: boolean }> {
  const result = await git(cwd, ['merge', '--no-edit', '-m', `Get latest from GitHub (${base})`, `origin/${base}`], { timeoutMs: 120_000 });
  if (result.code === 0) return { files: [], merged: true };
  const conflicted = (await git(cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
  if (!conflicted.length) {
    await git(cwd, ['merge', '--abort']);
    throw new HttpError(409, `Could not bring in the latest from ${base}: ${scrub(lastLines(result.stderr || result.stdout, 2))}`, 'merge_failed');
  }
  const locks = conflicted.filter((file) => LOCKFILES.test(file));
  if (locks.length) {
    await gitOk(cwd, ['checkout', '--theirs', '--', ...locks]);
    await gitOk(cwd, ['add', '--', ...locks]);
  }
  const files = conflicted.filter((file) => !LOCKFILES.test(file));
  if (!files.length) {
    await gitOk(cwd, ['commit', '-q', '--no-verify', '--no-edit']);
    return { files: [], merged: true };
  }
  return { files, merged: false };
}

/** Files that would go to GitHub still carrying conflict marks; these are never sent */
export async function filesWithConflictMarks(cwd: string, base: string): Promise<string[]> {
  const changed = (await git(cwd, ['diff', '--name-only', `origin/${base}`, 'HEAD'])).stdout.split('\n').filter(Boolean);
  if (!changed.length) return [];
  const found = await git(cwd, ['grep', '-l', '-I', '-E', '^(<{7}|>{7})( |$)', 'HEAD', '--', ...changed.slice(0, 2000)]);
  return found.stdout.split('\n').filter(Boolean).map((line) => line.replace(/^HEAD:/, ''));
}

/**
 * Files that would conflict if origin/<base> were merged now, worked out without touching the
 * workspace (git merge-tree, git 2.38+). Lockfiles are left out because they resolve themselves.
 * Null when git can't tell.
 */
export async function predictConflicts(cwd: string, base: string): Promise<string[] | null> {
  const result = await git(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', `origin/${base}`], { timeoutMs: 30_000 });
  if (result.code === 0) return [];
  if (result.code !== 1) return null;
  return result.stdout.split('\n').slice(1).filter(Boolean).filter((file) => !LOCKFILES.test(file));
}

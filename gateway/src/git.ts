/**
 * Git operations the gateway performs on imported repositories.
 *
 * Rules enforced here, not in the UI:
 *  - credentials reach git through GIT_ASKPASS from the environment, never in a
 *    URL, an argument or .git/config;
 *  - pushes are plain fast-forward pushes of a working branch; there is no force
 *    option anywhere in this file;
 *  - protected branches (the repository's default branch, configured names and
 *    anything GitHub marks protected) are never pushed to.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { HttpError, lastLines, run, type RunResult } from './util.js';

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

export async function git(cwd: string, args: string[], opts: { token?: string | null; timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<RunResult> {
  const base = opts.token ? ['-c', 'credential.helper=', '-c', 'core.askPass='] : [];
  // core.askPass is cleared so GIT_ASKPASS from the environment wins
  return run('git', [...base, ...args], {
    cwd,
    env: gitEnv(opts.token),
    timeoutMs: opts.timeoutMs ?? 120_000,
    onLine: opts.onLine ? (line) => opts.onLine!(line) : undefined,
  });
}

export async function gitOk(cwd: string, args: string[], opts: Parameters<typeof git>[2] = {}): Promise<string> {
  const result = await git(cwd, args, opts);
  if (result.code !== 0) {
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
  const status = await gitOk(cwd, ['status', '--porcelain', '--untracked-files=all']);
  const uncommitted = status ? status.split('\n').map((line) => line.slice(3)) : [];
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

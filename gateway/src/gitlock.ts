/**
 * Keeps git's lock files from ever blocking the person.
 *
 * Git writes `.git/index.lock` (and `HEAD.lock`, `config.lock`, `refs/.../x.lock`) while it works
 * and deletes them when it finishes. If git is killed half way (a time limit, a server restart
 * during an update, the machine running out of memory) the lock stays behind and every later git
 * command in that project fails with "Another git process seems to be running".
 *
 * Three layers:
 *  1. git commands that change the repository take turns per project inside the gateway;
 *  2. when a command still hits a lock, the lock is removed only if no git process is running in
 *     that project (checked in /proc); otherwise the command waits for the other one to finish;
 *  3. on startup, locks left in project repositories by a restart are cleared the same way.
 */

import fs from 'node:fs';
import path from 'node:path';

const queues = new Map<string, Promise<unknown>>();

/** Runs `job` after earlier jobs for the same repository have finished */
export function inTurn<T>(repo: string, job: () => Promise<T>): Promise<T> {
  const key = path.resolve(repo);
  const before = queues.get(key) ?? Promise.resolve();
  const result = before.then(job, job);
  const settled = result.then(() => undefined, () => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return result;
}

/** Commands that write to the index, HEAD or refs and so take git's lock files */
const WRITERS = new Set(['add', 'am', 'apply', 'branch', 'checkout', 'cherry-pick', 'clean', 'commit', 'config', 'fetch', 'gc', 'merge', 'mv', 'pull', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'tag', 'update-index', 'update-ref', 'read-tree', 'write-tree', 'remote', 'push', 'init', 'clone', 'submodule', 'worktree']);

export function isWriter(args: string[]): boolean {
  const command = args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c' && args[index - 1] !== '-C');
  return command !== undefined && WRITERS.has(command);
}

const LOCK_MESSAGE = /Unable to create '([^']+\.lock)': File exists|Another git process seems to be running|index\.lock|\.lock': File exists/i;

export function isLockError(text: string): boolean {
  return LOCK_MESSAGE.test(text);
}

/** The lock file named in git's message, or the index lock of the repository */
export function lockPathFrom(text: string, cwd: string): string | null {
  const named = text.match(/Unable to create '([^']+\.lock)'/);
  if (named) return named[1];
  const gitDir = findGitDir(cwd);
  return gitDir ? path.join(gitDir, 'index.lock') : null;
}

function findGitDir(start: string): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 40; i++) {
    const candidate = path.join(dir, '.git');
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) return candidate;
      if (stat.isFile()) {
        const pointer = fs.readFileSync(candidate, 'utf8').match(/gitdir:\s*(.+)/);
        if (pointer) return path.resolve(dir, pointer[1].trim());
      }
    } catch {
      /* keep looking upward */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

type GitActivity = 'running' | 'none' | 'unknown';

/**
 * Whether a git process is working in `workTree`. Process names are readable for every user, but
 * the working folder of another user's process is not, so an unreadable git process is "unknown".
 */
export function gitActivityIn(workTree: string): GitActivity {
  const root = path.resolve(workTree);
  let unknown = false;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return 'unknown';
  }
  for (const pid of entries) {
    if (Number(pid) === process.pid) continue;
    let comm = '';
    try {
      comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    } catch {
      continue;
    }
    if (comm !== 'git' && !comm.startsWith('git-')) continue;
    try {
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === root || cwd.startsWith(root + path.sep)) return 'running';
      // git -C <dir> keeps the caller's folder, so look at the command line too
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (cmdline.some((part) => part === root || part.startsWith(root + path.sep))) return 'running';
    } catch {
      unknown = true;
    }
  }
  return unknown ? 'unknown' : 'none';
}

/** How old a lock must be before it is treated as left behind when other git processes can't be inspected */
const UNKNOWN_STALE_MS = 20_000;

/**
 * Removes `lockFile` if it was left behind. Returns true when it is gone (removed now, or already).
 * A lock is never removed while a git process is known to be working in the repository.
 */
export function clearIfStale(lockFile: string, workTree: string, now = Date.now()): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockFile);
  } catch {
    return true;
  }
  if (!lockFile.endsWith('.lock') || !stat.isFile()) return false;
  const activity = gitActivityIn(workTree);
  if (activity === 'running') return false;
  if (activity === 'unknown' && now - stat.mtimeMs < UNKNOWN_STALE_MS) return false;
  try {
    fs.unlinkSync(lockFile);
    console.warn(`[gateway] removed a git lock left behind by an interrupted command: ${lockFile}`);
    return true;
  } catch {
    return !fs.existsSync(lockFile);
  }
}

const TOP_LOCKS = ['index.lock', 'HEAD.lock', 'config.lock', 'shallow.lock', 'packed-refs.lock', 'ORIG_HEAD.lock', 'FETCH_HEAD.lock', 'MERGE_HEAD.lock'];

/** Startup sweep: clears locks left in every repository under `projectsDir` */
export function sweepProjects(projectsDir: string | null | undefined): number {
  if (!projectsDir || !fs.existsSync(projectsDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(projectsDir)) {
    for (const workTree of [path.join(projectsDir, name), path.join(projectsDir, name, 'repo')]) {
      const gitDir = path.join(workTree, '.git');
      if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) continue;
      const locks = TOP_LOCKS.map((file) => path.join(gitDir, file)).concat(refLocks(path.join(gitDir, 'refs')));
      for (const lock of locks) {
        if (fs.existsSync(lock) && clearIfStale(lock, workTree)) removed += 1;
      }
    }
  }
  return removed;
}

function refLocks(dir: string, depth = 0): string[] {
  if (depth > 6) return [];
  let found: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found = found.concat(refLocks(full, depth + 1));
    else if (entry.name.endsWith('.lock')) found.push(full);
  }
  return found;
}

/** Plain words for a lock that is still held after waiting */
export const STILL_LOCKED = 'Git is busy in this project, probably the AI saving its work. Wait a few seconds and try again. If this keeps happening, restart Command Handler from More > Updates.';

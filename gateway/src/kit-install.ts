/**
 * Hands out the FAILSAFE kit: the two messages to paste into Lovable (failsafe-kit/build-prompts.mjs),
 * or the kit files committed straight into a project's working branch, for apps whose Lovable
 * project syncs with GitHub.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { projectDir } from './projects.js';
import { HttpError, run } from './util.js';

const kitRoot = () => path.join(config.repoRoot, 'failsafe-kit');
export const KIT_FILES = ['supabase/functions/failsafe/index.ts', 'src/components/failsafe/failsafeRunner.ts', 'src/components/failsafe/FailsafePanel.tsx'];

export async function kitPrompts(): Promise<string[]> {
  const mod = await import(pathToFileURL(path.join(kitRoot(), 'build-prompts.mjs')).href);
  return mod.prompts();
}

export const WIRE_UP_PROMPT = `FAILSAFE's files are now in the project (supabase/functions/failsafe/index.ts and src/components/failsafe/). Please:
1. Deploy the edge function "failsafe" with the default sign-in check (do not set verify_jwt = false).
2. Add a secret named FAILSAFE_ADMIN_EMAILS and ask me for its value (my email address).
3. Add a page at /admin/failsafe that renders the default export of src/components/failsafe/FailsafePanel.tsx. If the app has an admin area, put it there with the same protection and add "FAILSAFE" to its navigation; otherwise require a signed-in user.
Do not change the FAILSAFE files or anything else.`;

/** Writes the kit into the project's working copy and commits it on the working branch. */
export async function installKitInRepo(projectId: string) {
  const root = projectDir(projectId);
  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })).stdout.trim();
  if (!branch.startsWith(config.workingBranchPrefix)) throw new HttpError(409, `Start a working branch first (the project is on ${branch}).`, 'not_working_branch');
  for (const rel of KIT_FILES) {
    const to = path.join(root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(kitRoot(), rel), to);
  }
  await run('git', ['add', '--', ...KIT_FILES], { cwd: root });
  const commit = await run('git', ['commit', '-q', '-m', 'Add FAILSAFE backup kit (edge function and admin page)', '--', ...KIT_FILES], { cwd: root });
  if (commit.code !== 0 && !/nothing to commit/.test(commit.stdout + commit.stderr)) throw new Error(`git commit failed: ${commit.stderr.trim().slice(0, 300)}`);
  const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  return { branch, commit: sha, files: KIT_FILES, wireUpPrompt: WIRE_UP_PROMPT };
}

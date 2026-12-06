/**
 * Run supervisor.
 *
 * Every agent run goes through here. The gateway starts it on the engine, then
 * watches the engine's event stream on its own (so a run keeps being supervised
 * when the phone sleeps), enforces a time limit, records what changed, audits the
 * outcome and, after a build, runs diagnostics and at most N bounded repair runs.
 *
 * One agent executes per task today. A Task is modelled as stages with an
 * executor each, so a separate planning agent and building agent can be assigned
 * later without restructuring (see `StageAssignment`).
 */

import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';
import { audit } from './audit.js';
import { emit } from './events.js';
import { engine, followEngineEvents, type EngineEvent } from './engine.js';
import { git, gitOk, headSha, isProtectedBranch, currentBranch, newWorkingBranchName } from './git.js';
import { isIndependent, projectDir, readMeta } from './projects.js';
import { governanceCheck } from './governance.js';
import { HttpError, newId, readJsonFile } from './util.js';
import { pickModel, type AutoPick } from './auto.js';
import { autoContext, learnFromRateLimit, learnFromRun } from './modelstate.js';
import { agentContext } from './knowledge.js';

export type RunMode = 'plan' | 'build';
export type Agent = 'claude' | 'codex';
export const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** Future-proofing: which agent executes each stage of a task. Today both are the same agent. */
export interface StageAssignment {
  plan: { agent: Agent; model: string | null };
  build: { agent: Agent; model: string | null };
}

export interface RunRecord {
  id: string;
  projectId: string;
  mode: RunMode;
  agent: Agent;
  model: string | null;
  /** The model the engine actually ran, as a display name (for example "Claude Opus 4.5") */
  modelName?: string | null;
  replyStyle?: ReplyStyle;
  effort: string | null;
  prompt: string;
  kind: 'user' | 'repair';
  repairOf: string | null;
  repairAttempt: number;
  status: 'running' | 'succeeded' | 'failed' | 'stopped';
  branch: string;
  headBefore: string | null;
  headAfter: string | null;
  checkpoint: string | null;
  changedFiles: string[];
  planVerified: boolean | null;
  errors: string[];
  diagnostics: { ok: boolean; errorCount: number } | null;
  startedAt: string;
  finishedAt: string | null;
  /** Set when Auto chose the agent, model and effort, with the reason shown beside the reply */
  auto?: AutoPick | null;
  /** The run this one retried on another model after a limit or refusal */
  retryOf?: string | null;
}

const runs = new Map<string, RunRecord>();
const followers = new Map<string, AbortController>();
const timers = new Map<string, NodeJS.Timeout>();
const runsFile = (projectId: string) => path.join(config.dataDir, 'runs', `${projectId}.jsonl`);

function persist(run: RunRecord) {
  fs.mkdirSync(path.dirname(runsFile(run.projectId)), { recursive: true, mode: 0o700 });
  fs.appendFileSync(runsFile(run.projectId), `${JSON.stringify(run)}\n`, { mode: 0o600 });
}

export function listRuns(projectId: string, limit = 30): RunRecord[] {
  const live = [...runs.values()].filter((run) => run.projectId === projectId);
  let stored: RunRecord[] = [];
  try {
    stored = fs.readFileSync(runsFile(projectId), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as RunRecord);
  } catch {
    /* none yet */
  }
  const byId = new Map<string, RunRecord>();
  for (const run of [...stored, ...live]) byId.set(run.id, run);
  return [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
}

export function anyActiveRun(): RunRecord | null {
  return [...runs.values()].find((run) => run.status === 'running') ?? null;
}

export function activeRun(projectId: string): RunRecord | null {
  return [...runs.values()].find((run) => run.projectId === projectId && run.status === 'running') ?? null;
}

export type ReplyStyle = 'friendly' | 'detailed';

/** How the agents write their replies: plain-English summaries (default) or the full technical write-up */
export function replyStyle(): ReplyStyle {
  const all = readJsonFile<Record<string, string>>(path.join(config.dataDir, 'settings.json'), {});
  return all['reply.style'] === 'detailed' ? 'detailed' : 'friendly';
}

export interface StartRunInput {
  prompt: string;
  mode: RunMode;
  agent: Agent;
  model: string | null;
  effort: string | null;
  images?: Array<{ name: string; base64: string; mimeType: string }>;
  selection?: { selector: string; tag: string; text: string; route: string } | null;
  kind?: 'user' | 'repair';
  repairOf?: string | null;
  repairAttempt?: number;
  retryOf?: string | null;
}

/** What a run was started with, kept until it finishes so an Auto run can be retried on another model */
const inputs = new Map<string, StartRunInput>();

/** Null or "auto" means Auto picks the agent, model and effort for this request */
export const isAuto = (model: string | null | undefined) => !model || model === 'auto';

function recentFailures(projectId: string): number {
  const since = Date.now() - 2 * 3600_000;
  return listRuns(projectId, 20).filter((run) => run.mode === 'build' && run.status === 'failed' && run.kind === 'user' && Date.parse(run.finishedAt ?? run.startedAt) > since).length;
}

export async function startRun(projectId: string, input: StartRunInput): Promise<RunRecord> {
  if (activeRun(projectId)) throw new HttpError(409, 'A run is already in progress for this project. Stop it or wait.', 'busy');
  const active = await engine<{ hasActiveRequests?: boolean }>(`/api/chat/${projectId}/requests/active`);
  if (active?.hasActiveRequests) throw new HttpError(409, 'The engine is still finishing a run for this project.', 'busy');

  const meta = readMeta(projectId);
  const dir = projectDir(projectId);
  let branch = await currentBranch(dir).catch(() => 'unknown');
  if (input.mode === 'build' && meta.source === 'github' && isProtectedBranch(branch, meta.repo?.defaultBranch ?? null)) {
    // Agents never commit on the base branch itself: move to a working branch from right here, keeping every change
    const working = newWorkingBranchName('session');
    await gitOk(dir, ['checkout', '-q', '-b', working]);
    audit({ action: 'git.branch', projectId, outcome: 'ok', detail: { branch: working, from: branch, automatic: true } });
    branch = working;
  }

  const gate = await governanceCheck({ stage: input.mode === 'plan' ? 'plan' : 'build', projectId, summary: input.prompt.slice(0, 500) });
  if (!gate.allowed) throw new HttpError(403, `Governance declined: ${gate.reason}`, 'governance');

  let instruction = input.prompt;
  if (input.selection) {
    instruction += `\n\nSelected element in the live preview (route ${input.selection.route}): <${input.selection.tag}> matching \`${input.selection.selector}\`${input.selection.text ? ` with text "${input.selection.text}"` : ''}. Apply the request to this element.`;
  }

  // Auto: choose the agent, model and effort for this request (see auto.ts)
  let agent = input.agent;
  let model = input.model;
  let effort = input.effort;
  let pick: AutoPick | null = null;
  if (isAuto(input.model)) {
    const context = await autoContext(input.agent);
    pick = pickModel({
      mode: input.mode,
      prompt: input.prompt,
      images: input.images?.length ?? 0,
      selection: Boolean(input.selection),
      kind: input.kind ?? 'user',
      repairAttempt: input.repairAttempt ?? 0,
      recentFailures: recentFailures(projectId),
    }, context);
    agent = pick.agent;
    model = pick.model;
    effort = pick.effort;
  }

  const run: RunRecord = {
    id: newId('run'),
    projectId,
    mode: input.mode,
    agent,
    model,
    modelName: pick?.modelName ?? null,
    replyStyle: replyStyle(),
    effort,
    prompt: input.prompt,
    kind: input.kind ?? 'user',
    repairOf: input.repairOf ?? null,
    repairAttempt: input.repairAttempt ?? 0,
    status: 'running',
    branch,
    headBefore: await headSha(dir),
    headAfter: null,
    checkpoint: null,
    changedFiles: [],
    planVerified: null,
    errors: [],
    diagnostics: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    auto: pick,
    retryOf: input.retryOf ?? null,
  };
  runs.set(run.id, run);
  inputs.set(run.id, input);
  follow(projectId);

  try {
    const started = await engine<{ modelName?: string }>(`/api/chat/${projectId}/act`, {
      method: 'POST',
      timeoutMs: 120_000,
      body: {
        instruction,
        mode: input.mode,
        cliPreference: agent,
        selectedModel: model ?? undefined,
        reasoningEffort: effort ?? undefined,
        requestId: run.id,
        replyStyle: run.replyStyle,
        workbenchContext: agentContext(meta.profile, isIndependent(meta)),
        images: (input.images ?? []).map((image) => ({ name: image.name, base64_data: image.base64, mime_type: image.mimeType })),
      },
    });
    if (started?.modelName) run.modelName = String(started.modelName).slice(0, 80);
  } catch (error) {
    runs.delete(run.id);
    inputs.delete(run.id);
    throw error;
  }

  const limit = config.runMaxMinutes * 60_000;
  timers.set(run.id, setTimeout(() => void stopForTimeout(run), limit));
  emit(projectId, 'run.started', { run: run as unknown as Record<string, unknown> });
  audit({ action: 'run.start', projectId, outcome: 'started', detail: { runId: run.id, mode: run.mode, agent: run.agent, model: run.model, effort: run.effort, auto: pick ? { tier: pick.tier, reason: pick.reason, notes: pick.notes, score: pick.score } : null, branch, kind: run.kind, prompt: run.prompt.slice(0, 2000) } });
  return run;
}

async function stopForTimeout(run: RunRecord) {
  if (run.status !== 'running') return;
  run.errors.push(`Stopped after ${config.runMaxMinutes} minutes (WORKBENCH_RUN_MAX_MINUTES).`);
  await engine(`/api/chat/${run.projectId}/stop`, { method: 'POST' }).catch(() => undefined);
  setTimeout(() => {
    if (run.status === 'running') void finish(run, 'stopped');
  }, 15_000);
}

export async function stopRun(projectId: string): Promise<{ stopped: boolean }> {
  const run = activeRun(projectId);
  await engine(`/api/chat/${projectId}/stop`, { method: 'POST' }).catch(() => undefined);
  if (run) {
    run.errors.push('Stopped by owner.');
    setTimeout(() => {
      if (run.status === 'running') void finish(run, 'stopped');
    }, 10_000);
  }
  audit({ action: 'run.stop', projectId, outcome: 'ok', detail: { runId: run?.id ?? null } });
  return { stopped: Boolean(run) };
}

function follow(projectId: string) {
  if (followers.has(projectId)) return;
  const controller = new AbortController();
  followers.set(projectId, controller);
  const loop = async () => {
    while (!controller.signal.aborted) {
      await followEngineEvents(projectId, (event) => onEngineEvent(projectId, event), controller.signal);
      if (controller.signal.aborted) break;
      if (!activeRun(projectId)) break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    followers.delete(projectId);
  };
  void loop();
}

function onEngineEvent(projectId: string, event: EngineEvent) {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const requestId = typeof data.requestId === 'string' ? data.requestId : null;
  const run = requestId ? runs.get(requestId) : activeRun(projectId);
  if (!run || run.status !== 'running') return;

  if (event.type === 'error') {
    run.errors.push(String(event.error ?? 'Agent error'));
  } else if (event.type === 'message' && data.messageType === 'error') {
    addError(run, String(data.content ?? 'Agent error').slice(0, 2000));
  } else if (event.type === 'status') {
    const status = String(data.status ?? '');
    const metadata = (data.metadata ?? {}) as Record<string, unknown>;
    if (status === 'checkpoint_created' && typeof metadata.sha === 'string') run.checkpoint = metadata.sha;
    if (status === 'plan_verified') run.planVerified = true;
    if (status === 'plan_violation') {
      run.planVerified = false;
      run.errors.push('Plan run changed files.');
    }
    if (status === 'error') addError(run, String(data.message ?? 'Agent error'));
    if (status === 'rate_limit') learnFromRateLimit(metadata);
    if (status === 'retrying') emit(run.projectId, 'run.notice', { runId: run.id, text: String(data.message ?? 'Claude is retrying') });
    if (status === 'completed') {
      const message = String(data.message ?? '');
      if (/fail|error|terminated/i.test(message) && !/stopped/i.test(message)) addError(run, message);
      const stopped = /stopped/i.test(message);
      // The checkpoint and plan checks publish just before completion; give stragglers a moment
      setTimeout(() => void finish(run, stopped ? 'stopped' : run.errors.length ? 'failed' : 'succeeded'), 800);
    }
  }
}

/** One error, said once: the engine reports the same failure as a message, a status and in its completion */
function addError(run: RunRecord, text: string) {
  const clean = text.replace(/^Claude Code failed:\s*/i, '').trim();
  if (!clean || run.errors.some((existing) => existing.includes(clean) || clean.includes(existing))) return;
  run.errors.push(clean);
}

async function finish(run: RunRecord, status: RunRecord['status']) {
  if (run.status !== 'running') return;
  run.status = status;
  run.finishedAt = new Date().toISOString();
  clearTimeout(timers.get(run.id));
  timers.delete(run.id);
  const dir = projectDir(run.projectId);
  run.headAfter = await headSha(dir);
  const changed = new Set<string>();
  if (run.headBefore && run.headAfter && run.headBefore !== run.headAfter) {
    const diff = await git(dir, ['diff', '--name-only', `${run.headBefore}..${run.headAfter}`]);
    diff.stdout.split('\n').filter(Boolean).forEach((file) => changed.add(file));
  }
  const uncommitted = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  uncommitted.stdout.split('\n').filter(Boolean).forEach((line) => changed.add(line.slice(3)));
  run.changedFiles = [...changed].slice(0, 500);
  persist(run);
  runs.delete(run.id);
  emit(run.projectId, 'run.finished', { run: run as unknown as Record<string, unknown> });
  audit({
    action: 'run.finish',
    projectId: run.projectId,
    outcome: status === 'succeeded' ? 'ok' : 'failed',
    detail: { runId: run.id, status, mode: run.mode, agent: run.agent, branch: run.branch, headBefore: run.headBefore, headAfter: run.headAfter, checkpoint: run.checkpoint, changedFiles: run.changedFiles, planVerified: run.planVerified, errors: run.errors },
  });
  if (!activeRun(run.projectId)) {
    followers.get(run.projectId)?.abort();
  }
  const input = inputs.get(run.id);
  inputs.delete(run.id);
  if (status === 'failed') {
    const learned = learnFromRun(run.agent, run.model, run.errors);
    // An Auto run that a limit or refusal stopped before it changed anything gets one more try
    // on the model Auto picks now (the limit is recorded, so it won't pick the same one)
    if (learned && run.auto && !run.retryOf && run.changedFiles.length === 0 && input) {
      emit(run.projectId, 'run.notice', { runId: run.id, text: `${run.modelName ?? 'The model'} ${learned.kind === 'limit' ? 'hit a usage limit' : learned.kind === 'credits' ? 'needs extra usage credits' : 'is not available on this plan'}. Trying again on another model.` });
      await startRun(run.projectId, { ...input, model: null, effort: null, retryOf: run.id }).catch((error) =>
        emit(run.projectId, 'run.notice', { runId: run.id, text: `Could not retry on another model: ${error instanceof Error ? error.message : String(error)}` }));
      return;
    }
  }
  if (status === 'succeeded' && run.mode === 'build' && run.changedFiles.length > 0) {
    await afterBuild(run).catch((error) => emit(run.projectId, 'diagnostics.error', { message: error instanceof Error ? error.message : String(error) }));
  }
}

/** Diagnostics after a build, and bounded automatic repair. */
async function afterBuild(run: RunRecord) {
  const meta = readMeta(run.projectId);
  const dir = projectDir(run.projectId);
  if (!fs.existsSync(path.join(dir, 'tsconfig.json'))) return;
  emit(run.projectId, 'diagnostics.started', { runId: run.id, kind: 'typecheck' });
  const result = await engine<{ ok: boolean; errorCount: number; errors: Array<{ file: string; line: number; column: number; code: string; message: string }>; rawOutput?: string; timedOut?: boolean }>(
    `/api/projects/${run.projectId}/check`,
    { method: 'POST', timeoutMs: 180_000 },
  );
  run.diagnostics = { ok: result.ok, errorCount: result.errorCount };
  emit(run.projectId, 'diagnostics.finished', { runId: run.id, kind: 'typecheck', ok: result.ok, errorCount: result.errorCount, errors: result.errors.slice(0, 30) as unknown as Record<string, unknown> });
  audit({ action: 'diagnostics.typecheck', projectId: run.projectId, outcome: result.ok ? 'ok' : 'failed', detail: { runId: run.id, errorCount: result.errorCount } });
  const limit = Math.max(0, Math.min(2, meta.settings.autoRepair));
  const attempt = run.repairAttempt + 1;
  if (result.ok || attempt > limit) return;
  const list = result.errors.slice(0, 25).map((error) => `${error.file}:${error.line}:${error.column} ${error.code} ${error.message}`).join('\n');
  await startRun(run.projectId, {
    prompt: `The type check found ${result.errorCount} error(s) after the last change. Fix them without changing behavior beyond what is needed (automatic repair ${attempt} of ${limit}).\n\n${list}`,
    mode: 'build',
    agent: run.auto ? meta.settings.agent : run.agent,
    model: run.auto ? null : run.model,
    effort: run.auto ? null : run.effort,
    kind: 'repair',
    repairOf: run.repairOf ?? run.id,
    repairAttempt: attempt,
  });
}

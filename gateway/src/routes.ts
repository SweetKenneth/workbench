/**
 * API v1. Every route below the auth routes requires an authenticated principal;
 * every non-GET route also passes the same-origin write check. The OpenAPI
 * description lives in docs/openapi.yaml and is kept in step with this table.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import { assertSameOriginWrite, authenticate, listSessions, login, logout, ownerConfigured, signOutEverywhere, type Principal } from './auth.js';
import { audit, readAudit, verifyAudit } from './audit.js';
import { consumeApproval, requestApproval } from './approvals.js';
import { checkEngine, engine, engineHealth, engineRequest } from './engine.js';
import { emit, subscribe } from './events.js';
import { getJob, isJobRunning, listJobs, startJob } from './jobs.js';
import { assertNoMerge, branchStatus, diffAgainst, fetchBase, filesWithConflictMarks, git, gitOk, isProtectedBranch, mergeBase, mergeInProgress, predictConflicts, pushHeadToBase, pushWorkingBranch, currentBranch, saveLooseChanges, startMergeForAgent } from './git.js';
import { githubToken, githubUser, isBranchProtected, listRepos, openPullRequest } from './github.js';
import { assertProjectId, getProject, importRepository, isIndependent, listProjects, projectDir, readMeta, refreshProfile, removeProject, startWorkingBranch, writeMeta } from './projects.js';
import { activeRun, anyActiveRun, EFFORTS, listRuns, replyStyle, startRun, stopRun, type Agent, type RunMode } from './runs.js';
import { closePreviewProxy, ensurePreviewProxy, previewOrigin, previewProxyPort } from './preview-proxy.js';
import { createVercelProject, deployFromGit, getDeployment, getVercelProject, githubRepoId, listDeployments, listVercelProjects, vercelToken } from './vercel.js';
import { databaseInfo, deleteSource, downloadSource, kitSourceDir, planStep, runStep, setTarget, uploadSource, verifyRows } from './database.js';
import { useKitBackup } from './kit.js';
import { installKitInRepo, kitPrompts, WIRE_UP_PROMPT } from './kit-install.js';
import { governanceInfo } from './governance.js';
import { deleteSecret, secretInfo, setSecret } from './secrets.js';
import { HttpError, readJson, sendJson, str } from './util.js';
import { readSetting, writeSetting } from './settings.js';
import { requestUpdate, updateRunning, updateStatus } from './updates.js';
import { MAX_INSTRUCTIONS, playbookFor, saveWorkspaceInstructions, workspaceInstructions } from './knowledge.js';
import { installSkillFromMarkdown, installSkillFromZip, listSkills, readSkill, removeSkill } from './skills.js';
import { AUTO_STYLES, FAMILIES, pickModel, type AutoStyle } from './auto.js';
import { autoContext, clearModelHealth, readModels, readUsage, type PlanUsage } from './modelstate.js';
import { followEngineEvents } from './engine.js';
import { captureInfo, copySecrets, copyStorage, endCapture, planSecretsCopy, planStorageCopy, readEverything, setFunctionUrl, startCapture, verifyStorage } from './capture.js';
import { deployableFunctions, deployFunctions, planDeploy } from './functions-deploy.js';
import fs from 'node:fs';
import path from 'node:path';
import { addTrack, listTracks, removeTrack, streamTrack } from './music.js';
import { checkNames, copyProject, createProject, repointPlan, repointToOwnSupabase, type BackendChoice } from './independent.js';
import { cloudflareStatus, connectCloudflare, deleteImage, generateImage, imageFile, listImages, saveImageToProject } from './images.js';

type Ctx = { req: IncomingMessage; res: ServerResponse; params: Record<string, string>; query: URLSearchParams; principal: Principal };
type Handler = (ctx: Ctx) => Promise<unknown> | unknown;
interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler; raw?: boolean }

const routes: Route[] = [];
function route(method: string, path: string, handler: Handler, raw = false) {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:([a-zA-Z]+)/g, (_, key: string) => { keys.push(key); return '([^/]+)'; })}$`);
  routes.push({ method, pattern, keys, handler, raw });
}

const pid = (ctx: Ctx) => assertProjectId(ctx.params.id);
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]/-]{0,80}$/;

/* ------------------------------------------------------------------ system */

route('GET', '/api/v1/system/status', async () => {
  const health = await checkEngine();
  let agents: unknown = null;
  let cli: unknown = null;
  if (health.ok) {
    agents = await engine('/api/settings/agent-auth').catch((error) => ({ error: String(error.message ?? error) }));
    cli = await engine('/api/settings/cli-status').catch(() => null);
  }
  return {
    engine: health,
    agents,
    cli,
    connections: {
      github: secretInfo('github.token'),
      vercel: { ...secretInfo('vercel.token'), teamId: readSetting('vercel.teamId') },
      cloudflare: cloudflareStatus(),
      supabase: secretInfo('supabase.accessToken'),
    },
    gitHost: { local: config.gitHost !== 'https://github.com' },
    governance: governanceInfo(),
    limits: { runMaxMinutes: config.runMaxMinutes, autoRepairDefault: config.autoRepairDefault, workingBranchPrefix: config.workingBranchPrefix, protectedBranches: config.protectedBranches },
    audit: verifyAudit(),
    disk: diskSpace(),
  };
});

/** Free space where projects live; full disks make git, installs and builds fail in confusing ways */
function diskSpace(): { free: number; total: number } | null {
  try {
    const stats = fs.statfsSync(engineHealth().projectsDir || config.dataDir);
    return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- updates */

route('GET', '/api/v1/system/update', ({ query }) => updateStatus(query.get('refresh') === '1'));
route('POST', '/api/v1/system/update/approval', async () => {
  const status = await updateStatus(true);
  if (!status.enabled) throw new HttpError(409, 'Updates from the app are not set up on this server yet. Run the installer once from the console (docs/SERVER.md).', 'updates_off');
  if (updateRunning(status)) throw new HttpError(409, 'An update is already running.', 'busy');
  const busy = anyActiveRun();
  if (busy) throw new HttpError(409, 'An agent is still working. Updating restarts Command Handler, so wait for it to finish or stop it first.', 'busy');
  const behind = status.latest?.behind ?? 0;
  return requestApproval('system.update', 'system', { to: status.latest?.short ?? 'latest' }, [
    behind ? `Install ${behind} ${behind === 1 ? 'change' : 'changes'} from GitHub (newest: ${status.latest?.subject}).` : 'Reinstall the current version from GitHub.',
    'Command Handler goes offline while it builds, about 10 to 20 minutes, then comes back by itself.',
    'Your projects, chats, sign-ins and settings stay as they are.',
  ], 'update');
});
route('POST', '/api/v1/system/update', async ({ req }) => {
  const body = await readJson(req);
  const status = await updateStatus();
  consumeApproval(body.approvalId, body.confirm, 'system.update', 'system', { to: status.latest?.short ?? 'latest' });
  if (anyActiveRun()) throw new HttpError(409, 'An agent started working. Try again when it finishes.', 'busy');
  requestUpdate();
  audit({ action: 'system.update', outcome: 'started', detail: { from: status.current?.short ?? null, to: status.latest?.short ?? null } });
  return updateStatus();
});

route('GET', '/api/v1/agents/models', ({ query }) => readModels(query.get('refresh') === '1'));

/* Auto model choice: what each model can do right now, the owner's Auto settings, plan usage */
function autoSummary(context: Awaited<ReturnType<typeof autoContext>>, usage: PlanUsage | null) {
  return {
    style: context.style,
    extraCredits: context.allowExtraCredits,
    codexFallback: context.codexFallback,
    claude: { signedIn: context.claude.signedIn, families: FAMILIES.map((family) => context.claude.families[family]) },
    codex: context.codex,
    usage,
  };
}
route('GET', '/api/v1/agents/auto', async ({ query }) => {
  const refresh = query.get('refresh') === '1';
  const context = await autoContext('claude', { refresh });
  return autoSummary(context, await readUsage(refresh, refresh));
});
route('PUT', '/api/v1/settings/auto', async ({ req }) => {
  const body = await readJson(req);
  if (body.style !== undefined) {
    if (!AUTO_STYLES.includes(body.style as AutoStyle)) throw new HttpError(400, 'style must be balanced, save or best', 'invalid');
    writeSetting('auto.style', body.style === 'balanced' ? null : String(body.style));
  }
  if (body.extraCredits !== undefined) writeSetting('auto.extraCredits', body.extraCredits === true ? '1' : null);
  if (body.codexFallback !== undefined) writeSetting('auto.codexFallback', body.codexFallback === true ? '1' : null);
  audit({ action: 'settings.auto', outcome: 'ok', detail: { style: body.style, extraCredits: body.extraCredits, codexFallback: body.codexFallback } });
  const context = await autoContext('claude');
  return autoSummary(context, await readUsage());
});
route('POST', '/api/v1/agents/models/recheck', async () => {
  clearModelHealth();
  const context = await autoContext('claude', { refresh: true });
  return autoSummary(context, await readUsage(true, true));
});
route('PUT', '/api/v1/settings/timezone', async ({ req }) => {
  const body = await readJson(req);
  const zone = str(body.zone, 'zone', { max: 64, pattern: /^[A-Za-z0-9_+\-/]+$/ });
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    throw new HttpError(400, 'Unknown time zone', 'invalid');
  }
  writeSetting('owner.timezone', zone);
  return { zone };
});
route('GET', '/api/v1/agents/auth', () => engine('/api/settings/agent-auth'));

const AGENTS = new Set(['claude', 'codex']);
function agentParam(ctx: Ctx): Agent {
  if (!AGENTS.has(ctx.params.agent)) throw new HttpError(404, 'Unknown agent', 'not_found');
  return ctx.params.agent as Agent;
}
route('GET', '/api/v1/agents/:agent/sign-in', (ctx) => engine(`/api/settings/agent-auth/${agentParam(ctx)}`));
route('POST', '/api/v1/agents/:agent/sign-in', async (ctx) => {
  const agent = agentParam(ctx);
  audit({ action: 'agent.sign_in.start', outcome: 'started', detail: { agent } });
  return engine(`/api/settings/agent-auth/${agent}`, { method: 'POST', body: {} });
});
route('PATCH', '/api/v1/agents/:agent/sign-in', async (ctx) => {
  const body = await readJson(ctx.req);
  const code = str(body.code, 'code', { max: 400 });
  return engine(`/api/settings/agent-auth/${agentParam(ctx)}`, { method: 'PATCH', body: { code } });
});
route('DELETE', '/api/v1/agents/:agent/sign-in', (ctx) => engine(`/api/settings/agent-auth/${agentParam(ctx)}`, { method: 'DELETE' }));

/* ---------------------------------------------------------------- settings */


route('PUT', '/api/v1/settings/connections/github', async ({ req }) => {
  const body = await readJson(req);
  if (body.token === null) {
    deleteSecret('github.token');
    audit({ action: 'settings.github.disconnect', outcome: 'ok' });
    return { connected: false };
  }
  const token = str(body.token, 'token', { max: 300, pattern: /^[A-Za-z0-9_]+$/ });
  const user = await githubUser(token);
  setSecret('github.token', token);
  audit({ action: 'settings.github.connect', outcome: 'ok', detail: { login: user.login } });
  return { connected: true, login: user.login };
});

route('PUT', '/api/v1/settings/connections/vercel', async ({ req }) => {
  const body = await readJson(req);
  if (body.token === null) {
    deleteSecret('vercel.token');
    writeSetting('vercel.teamId', null);
    audit({ action: 'settings.vercel.disconnect', outcome: 'ok' });
    return { connected: false };
  }
  const token = str(body.token, 'token', { max: 300, pattern: /^[A-Za-z0-9_-]+$/ });
  const teamId = str(body.teamId, 'teamId', { optional: true, max: 100, pattern: /^[A-Za-z0-9_-]+$/ }) || null;
  setSecret('vercel.token', token);
  writeSetting('vercel.teamId', teamId);
  try {
    await listVercelProjects(teamId);
  } catch (error) {
    deleteSecret('vercel.token');
    throw error;
  }
  audit({ action: 'settings.vercel.connect', outcome: 'ok', detail: { teamId } });
  return { connected: true, teamId };
});

route('GET', '/api/v1/settings/reply-style', () => ({ style: replyStyle() }));
route('PUT', '/api/v1/settings/reply-style', async ({ req }) => {
  const body = await readJson(req);
  if (body.style !== 'friendly' && body.style !== 'detailed') throw new HttpError(400, 'style must be friendly or detailed', 'invalid');
  writeSetting('reply.style', body.style === 'detailed' ? 'detailed' : null);
  audit({ action: 'settings.reply_style', outcome: 'ok', detail: { style: body.style } });
  return { style: replyStyle() };
});
route('GET', '/api/v1/settings/sessions', ({ principal }) => listSessions(principal.kind === 'session' ? principal.sessionId : undefined));
route('POST', '/api/v1/settings/sessions/revoke-all', () => {
  const count = signOutEverywhere();
  audit({ action: 'auth.revoke_all', outcome: 'ok', detail: { count } });
  return { revoked: count };
});

route('GET', '/api/v1/audit', ({ query }) => ({ entries: readAudit({ projectId: query.get('projectId') ?? undefined, limit: Math.min(Number(query.get('limit')) || 100, 500) }), chain: verifyAudit({ full: true }) }));
route('GET', '/api/v1/governance', () => governanceInfo());

/* ------------------------------------------------------------------ GitHub */

route('GET', '/api/v1/github/repos', async ({ query }) => ({ repos: await listRepos(query.get('q') ?? '') }));
route('POST', '/api/v1/github/import', async ({ req }) => {
  const body = await readJson(req);
  const fullName = str(body.fullName, 'fullName', { max: 140 });
  const baseBranch = str(body.baseBranch, 'baseBranch', { optional: true, max: 120 }) || undefined;
  const agent = body.agent === 'codex' ? 'codex' : 'claude';
  const job = startJob('import', 'import', (log) => importRepository({ fullName, baseBranch, agent }, log), { exclusiveKey: `import:${fullName}`, detail: { fullName, baseBranch } });
  return { jobId: job.id };
});

/* ------------------------------------------- independent projects */

// A new project with a repository of its own, started from the Command Handler starter
route('POST', '/api/v1/projects/new', async ({ req }) => {
  const body = await readJson(req);
  const names = checkNames({ name: body.name, repoName: body.repoName });
  const raw = (body.backend ?? {}) as Record<string, unknown>;
  const backend: BackendChoice = raw.mode === 'existing'
    ? { mode: 'existing', url: String(raw.url ?? ''), key: String(raw.key ?? '') }
    : raw.mode === 'create' ? { mode: 'create', organization: typeof raw.organization === 'string' ? raw.organization : undefined } : { mode: 'none' };
  const agent = body.agent === 'codex' ? 'codex' : 'claude';
  const job = startJob('import', 'new project', (log) => createProject({ ...names, private: body.private !== false, backend, agent }, log), { exclusiveKey: `new:${names.repoName}`, detail: { repoName: names.repoName, backend: backend.mode } });
  return { jobId: job.id };
});

// Copy and continue: a new repository with the full history and what you have now
route('POST', '/api/v1/projects/:id/copy', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const names = checkNames({ name: body.name, repoName: body.repoName });
  const job = startJob('import', id, (log) => copyProject({ projectId: id, ...names, private: body.private !== false }, log), { exclusiveKey: `new:${names.repoName}`, detail: { from: id, repoName: names.repoName } });
  return { jobId: job.id };
});

// Copy a GitHub repository into a new one of your own, without importing the original
route('POST', '/api/v1/github/copy', async ({ req }) => {
  const body = await readJson(req);
  const fullName = str(body.fullName, 'fullName', { max: 140 });
  const names = checkNames({ name: body.name, repoName: body.repoName });
  const job = startJob('import', 'copy', (log) => copyProject({ fullName, ...names, private: body.private !== false }, log), { exclusiveKey: `new:${names.repoName}`, detail: { from: fullName, repoName: names.repoName } });
  return { jobId: job.id };
});

route('GET', '/api/v1/projects/:id/backend', async (ctx) => repointPlan(pid(ctx)));
route('POST', '/api/v1/projects/:id/backend', async (ctx) => {
  const body = await readJson(ctx.req);
  return repointToOwnSupabase(pid(ctx), { url: body.url, key: body.key, confirm: body.confirm });
});

/* ---------------------------------------------------------------- projects */

route('GET', '/api/v1/projects', async () => ({ projects: await listProjects() }));
route('GET', '/api/v1/projects/:id', async (ctx) => {
  const id = pid(ctx);
  return { project: await getProject(id), activeRun: activeRun(id) };
});
route('PATCH', '/api/v1/projects/:id', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const meta = readMeta(id);
  const settings = { ...meta.settings };
  if (body.agent !== undefined) {
    if (!AGENTS.has(String(body.agent))) throw new HttpError(400, 'agent must be claude or codex', 'invalid');
    settings.agent = body.agent as Agent;
  }
  if (body.model !== undefined) settings.model = body.model === null || body.model === 'auto' ? null : str(body.model, 'model', { pattern: MODEL });
  if (body.effort !== undefined) {
    if (body.effort !== null && !EFFORTS.includes(body.effort as (typeof EFFORTS)[number])) throw new HttpError(400, 'Unknown effort', 'invalid');
    settings.effort = (body.effort as string | null) ?? null;
  }
  if (body.autoRepair !== undefined) settings.autoRepair = Math.max(0, Math.min(2, Number(body.autoRepair) || 0));
  writeMeta({ ...meta, settings });
  if (body.agent !== undefined || body.model !== undefined) {
    await engine(`/api/projects/${id}`, { method: 'PUT', body: { preferredCli: settings.agent, selectedModel: settings.model ?? undefined } }).catch(() => undefined);
  }
  return { settings };
});
route('POST', '/api/v1/projects/:id/profile', (ctx) => ({ profile: refreshProfile(pid(ctx)) }));

/* Music: the owner's own songs, shuffled in the app. Stored on this server, never in the repository. */
route('GET', '/api/v1/music', () => ({ tracks: listTracks() }));
route('POST', '/api/v1/music', async ({ req }) => ({ track: await addTrack(req, typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined) }));
route('GET', '/api/v1/music/:track', ({ req, res, params }) => streamTrack(params.track, req, res), true);
route('DELETE', '/api/v1/music/:track', ({ params }) => removeTrack(params.track));

/* Skills (Lovable exports them as .zip in the same SKILL.md format) */
route('GET', '/api/v1/skills', () => ({ skills: listSkills() }));
route('GET', '/api/v1/skills/:name', (ctx) => readSkill(ctx.params.name));
route('POST', '/api/v1/skills', async ({ req }) => {
  const body = await readJson(req, 70 * 1024 * 1024);
  const replace = body.replace === true;
  const skill = typeof body.zip === 'string'
    ? await installSkillFromZip(str(body.zip, 'zip', { max: 70 * 1024 * 1024, pattern: /^[A-Za-z0-9+/=]+$/ }), replace)
    : installSkillFromMarkdown(str(body.markdown, 'markdown', { max: 100_000 }), replace);
  audit({ action: 'skills.install', outcome: 'ok', detail: { name: skill.name, files: skill.files, bytes: skill.bytes, replace } });
  return { skill, skills: listSkills() };
});
route('DELETE', '/api/v1/skills/:name', (ctx) => {
  removeSkill(ctx.params.name);
  audit({ action: 'skills.remove', outcome: 'ok', detail: { name: ctx.params.name } });
  return { skills: listSkills() };
});

/* What the agent knows up front: workspace rules, project rules, the repo's rule file, the stack playbook */
route('GET', '/api/v1/settings/instructions', () => ({ text: workspaceInstructions(), max: MAX_INSTRUCTIONS }));
route('PUT', '/api/v1/settings/instructions', async ({ req }) => {
  const body = await readJson(req);
  const text = saveWorkspaceInstructions(typeof body.text === 'string' ? body.text : '');
  audit({ action: 'settings.instructions', outcome: 'ok', detail: { length: text.length } });
  return { text, max: MAX_INSTRUCTIONS };
});
route('GET', '/api/v1/projects/:id/knowledge', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  const engineKnowledge = await engine<{ customInstructions?: string; knowledgeFile?: string | null; knowledgeFileContent?: string }>(`/api/projects/${id}/instructions`).catch(() => null);
  const playbook = playbookFor(meta.profile, isIndependent(meta));
  return {
    instructions: engineKnowledge?.customInstructions ?? '',
    max: MAX_INSTRUCTIONS,
    repoFile: engineKnowledge?.knowledgeFile ?? null,
    repoFilePreview: (engineKnowledge?.knowledgeFileContent ?? '').slice(0, 1200),
    playbook: playbook ? { id: playbook.id, name: playbook.name, text: playbook.text } : null,
    workspace: workspaceInstructions().length > 0,
  };
});
route('PUT', '/api/v1/projects/:id/knowledge', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const text = (typeof body.instructions === 'string' ? body.instructions : '').replace(/\r\n/g, '\n').trim();
  if (text.length > MAX_INSTRUCTIONS) throw new HttpError(400, `Keep project instructions under ${MAX_INSTRUCTIONS.toLocaleString()} characters (they are ${text.length.toLocaleString()}).`, 'too_long');
  await engine(`/api/projects/${id}/instructions`, { method: 'PUT', body: { customInstructions: text } });
  audit({ action: 'project.instructions', projectId: id, outcome: 'ok', detail: { length: text.length } });
  return { instructions: text };
});

/* Remove a project from Command Handler. The GitHub repository is never touched. */
async function removalPlan(id: string) {
  const meta = readMeta(id);
  if (activeRun(id)) throw new HttpError(409, 'The agent is working in this project. Stop it first, then remove the project.', 'busy');
  if (isJobRunning(`sync:${id}`)) throw new HttpError(409, 'A GitHub sync is running for this project. Try again when it finishes.', 'busy');
  let unsent = 0;
  let unsaved = 0;
  if (meta.source === 'github') {
    try {
      const status = await branchStatus(projectDir(id), meta.baseBranch, meta.repo?.defaultBranch ?? null);
      unsent = meta.shipTo === 'branch' ? (status.upstream ? status.unpushed ?? 0 : status.ahead) : status.ahead;
      unsaved = status.uncommitted.length;
    } catch {
      /* the folder may already be gone; removal still cleans up */
    }
  }
  const copies = ['capture', 'db-sources'].some((dir) => fs.existsSync(path.join(config.dataDir, dir, id)));
  return { meta, unsent, unsaved, copies };
}
route('POST', '/api/v1/projects/:id/remove/approval', async (ctx) => {
  const id = pid(ctx);
  const { meta, unsent, unsaved, copies } = await removalPlan(id);
  const github = meta.source === 'github' && meta.repo;
  const lines = github
    ? [
        `Removes ${meta.repo!.fullName} from Command Handler: its copy on this server, chat history, runs and images.`,
        'Your GitHub repository is not touched. You can import it again any time.',
      ]
    : ['This project only exists in Command Handler. Removing it deletes it for good.'];
  if (unsent) lines.push(`⚠️ ${unsent} ${unsent === 1 ? 'change here is' : 'changes here are'} not on GitHub yet and will be lost. Send ${unsent === 1 ? 'it' : 'them'} first to keep ${unsent === 1 ? 'it' : 'them'}.`);
  if (unsaved) lines.push(`⚠️ ${unsaved} unsaved ${unsaved === 1 ? 'file' : 'files'} will be lost.`);
  if (copies) lines.push('Saved database copies are moved to a removed folder on the server, not deleted.');
  const phrase = !github ? 'delete forever' : unsent || unsaved ? 'remove anyway' : 'remove';
  return requestApproval('project.remove', id, { unsent, unsaved }, lines, phrase);
});
route('POST', '/api/v1/projects/:id/remove', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const { unsent, unsaved } = await removalPlan(id);
  consumeApproval(body.approvalId, body.confirm, 'project.remove', id, { unsent, unsaved });
  const result = await removeProject(id, { keepDatabaseCopies: body.keepDatabaseCopies !== false });
  audit({ action: 'project.remove', projectId: id, outcome: 'ok', detail: { ...result, unsent, unsaved } });
  return result;
});

/* -------------------------------------------------------------------- runs */

route('POST', '/api/v1/projects/:id/runs', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req, 40 * 1024 * 1024);
  const mode = body.mode === 'plan' ? 'plan' : body.mode === 'build' ? 'build' : null;
  if (!mode) throw new HttpError(400, 'mode must be plan or build', 'invalid');
  const meta = readMeta(id);
  const agent = (body.agent ?? meta.settings.agent) as Agent;
  if (!AGENTS.has(agent)) throw new HttpError(400, 'agent must be claude or codex', 'invalid');
  const model = body.model === undefined ? meta.settings.model : body.model === null || body.model === 'auto' ? null : str(body.model, 'model', { pattern: MODEL });
  const effort = body.effort === undefined ? meta.settings.effort : (body.effort as string | null);
  if (effort !== null && !EFFORTS.includes(effort as (typeof EFFORTS)[number])) throw new HttpError(400, 'Unknown effort', 'invalid');
  const images = Array.isArray(body.images) ? body.images.slice(0, 6).map((image: Record<string, unknown>, index: number) => ({
    name: str(image.name ?? `image-${index + 1}`, 'image name', { max: 80 }),
    base64: str(image.base64, 'image data', { max: 12 * 1024 * 1024, pattern: /^[A-Za-z0-9+/=]+$/ }),
    mimeType: str(image.mimeType, 'image type', { pattern: /^image\/(png|jpeg|gif|webp)$/ }),
  })) : [];
  const selection = body.selection && typeof body.selection === 'object' ? {
    selector: str((body.selection as Record<string, unknown>).selector, 'selector', { max: 400 }),
    tag: str((body.selection as Record<string, unknown>).tag, 'tag', { max: 40 }),
    text: str((body.selection as Record<string, unknown>).text, 'text', { optional: true, max: 200 }),
    route: str((body.selection as Record<string, unknown>).route, 'route', { optional: true, max: 300 }) || '/',
  } : null;
  const prompt = str(body.prompt, 'prompt', { max: 40_000 });
  writeMeta({ ...meta, settings: { ...meta.settings, agent, model, effort } });
  const caughtUp = await catchUpWithGitHub(id);
  const run = await startRun(id, { prompt, mode: mode as RunMode, agent, model, effort, images, selection });
  if (caughtUp) emit(id, 'run.notice', { runId: run.id, text: caughtUp.text, refreshGit: caughtUp.changed });
  return { run };
});
route('GET', '/api/v1/projects/:id/runs', (ctx) => ({ runs: listRuns(pid(ctx)), active: activeRun(pid(ctx)) }));
/** What Auto would pick for this text right now, so the composer can say so before sending */
route('POST', '/api/v1/projects/:id/auto/preview', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const meta = readMeta(id);
  const mode = body.mode === 'build' ? 'build' : 'plan';
  const prompt = str(body.prompt ?? '', 'prompt', { optional: true, max: 40_000 }) || '';
  const context = await autoContext(meta.settings.agent);
  const recent = listRuns(id, 20).filter((run) => run.mode === 'build' && run.status === 'failed' && run.kind === 'user' && Date.parse(run.finishedAt ?? run.startedAt) > Date.now() - 2 * 3600_000).length;
  return pickModel({ mode, prompt, images: Math.max(0, Math.min(6, Number(body.images) || 0)), selection: body.selection === true, kind: 'user', repairAttempt: 0, recentFailures: recent }, context);
});
route('POST', '/api/v1/projects/:id/runs/stop', (ctx) => stopRun(pid(ctx)));
route('GET', '/api/v1/projects/:id/messages', async (ctx) => {
  const id = pid(ctx);
  const limit = String(Math.min(Math.max(Number(ctx.query.get('limit')) || 80, 1), 300));
  const offset = String(Math.max(Number(ctx.query.get('offset')) || 0, 0));
  const { status, body } = await engineRequest(`/api/chat/${id}/messages`, { query: { limit, offset, order: 'latest' } });
  const record = (body ?? {}) as { data?: unknown[]; totalCount?: number; pagination?: { hasMore?: boolean }; error?: string };
  if (status >= 400) throw new HttpError(status, record.error ?? 'Could not load messages', 'engine_error');
  // The engine returns the newest page already in chronological order; sort defensively anyway
  const messages = [...((record.data ?? []) as Array<{ createdAt?: string }>)].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  return { messages, totalCount: record.totalCount ?? 0, hasMore: Boolean(record.pagination?.hasMore) };
});

/* Event stream: engine events and gateway events for one project, as SSE */
route('GET', '/api/v1/projects/:id/events', (ctx) => {
  const id = pid(ctx);
  const { req, res } = ctx;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`retry: 3000\n\n`);
  const send = (source: string, payload: string) => {
    if (!res.writableEnded) res.write(`event: ${source}\ndata: ${payload}\n\n`);
  };
  const controller = new AbortController();
  const unsubscribe = subscribe(id, (event) => send('gateway', JSON.stringify(event)));
  void (async () => {
    while (!controller.signal.aborted) {
      await followEngineEvents(id, (_event, raw) => send('engine', raw), controller.signal);
      if (controller.signal.aborted) break;
      send('gateway', JSON.stringify({ type: 'engine.reconnecting', projectId: id, data: {}, at: new Date().toISOString() }));
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  })();
  const keepAlive = setInterval(() => res.write(`: keep-alive\n\n`), 20_000);
  req.on('close', () => {
    controller.abort();
    unsubscribe();
    clearInterval(keepAlive);
  });
  return undefined;
}, true);

/* ------------------------------------------------------------------- files */

route('GET', '/api/v1/projects/:id/tree', (ctx) => engine(`/api/repo/${pid(ctx)}/tree`, { query: { dir: ctx.query.get('dir') ?? undefined, path: ctx.query.get('path') ?? undefined, depth: ctx.query.get('depth') ?? undefined } }));
/** A path inside the project, written the one way git and the engine both understand. Nothing
    outside the project and nothing in .git (where a hook would run on the next commit). */
function repoPath(raw: unknown): string {
  const text = str(raw, 'path', { max: 500 }).replace(/\\/g, '/');
  const clean = path.posix.normalize(text).replace(/^(\.\/)+/, '');
  if (!clean || clean === '.' || clean.includes('\0') || clean.startsWith('/') || clean === '..' || clean.startsWith('../')) {
    throw new HttpError(400, 'That file is outside the project.', 'bad_path');
  }
  if (clean.split('/').some((part) => part.toLowerCase() === '.git')) throw new HttpError(403, "Files inside .git can't be opened or changed here.", 'forbidden');
  return clean;
}

route('GET', '/api/v1/projects/:id/file', (ctx) => engine(`/api/repo/${pid(ctx)}/file`, { query: { path: repoPath(ctx.query.get('path')) } }));
route('PUT', '/api/v1/projects/:id/file', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req, 8 * 1024 * 1024);
  const filePath = repoPath(body.path);
  if (typeof body.content !== 'string') throw new HttpError(400, 'content must be text', 'invalid');
  if (activeRun(id)) throw new HttpError(409, 'An agent is running. Save after it finishes so its checkpoint stays clean.', 'busy');
  const result = await engine(`/api/repo/${id}/file`, { method: 'PUT', query: { path: filePath }, body: { content: body.content, path: filePath } });
  // Owner edits get their own commit on the working branch instead of riding along in the next agent checkpoint
  let commit: string | null = null;
  const meta = readMeta(id);
  if (meta.source === 'github') {
    const dir = projectDir(id);
    if (!isProtectedBranch(await currentBranch(dir), meta.repo?.defaultBranch ?? null)) {
      await gitOk(dir, ['add', '--', filePath]);
      const staged = await gitOk(dir, ['diff', '--cached', '--name-only']);
      if (staged) {
        await gitOk(dir, ['commit', '-q', '-m', `Edit ${filePath}`, '--', filePath]);
        commit = await gitOk(dir, ['rev-parse', 'HEAD']);
      }
    }
  }
  audit({ action: 'file.save', projectId: id, outcome: 'ok', detail: { path: filePath, bytes: body.content.length, commit } });
  return { ...(result as Record<string, unknown>), commit };
});
/* ------------------------------------------------------------ image studio */

route('PUT', '/api/v1/settings/connections/cloudflare', async ({ req }) => {
  const body = await readJson(req);
  return connectCloudflare(body.accountId, body.token === null ? null : body.token);
});
route('GET', '/api/v1/projects/:id/images', (ctx) => ({ images: listImages(pid(ctx)), connection: cloudflareStatus() }));
route('POST', '/api/v1/projects/:id/images', async (ctx) => {
  const body = await readJson(ctx.req, 16 * 1024);
  return { image: await generateImage(pid(ctx), body.prompt, body.steps) };
});
route('GET', '/api/v1/projects/:id/images/:image', (ctx) => {
  const file = imageFile(pid(ctx), ctx.params.image);
  ctx.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=31536000, immutable' });
  fs.createReadStream(file).pipe(ctx.res);
}, true);
route('POST', '/api/v1/projects/:id/images/:image/save', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  return saveImageToProject(id, ctx.params.image, body.path, body.overwrite === true, Boolean(activeRun(id)));
});
route('DELETE', '/api/v1/projects/:id/images/:image', (ctx) => deleteImage(pid(ctx), ctx.params.image));
route('GET', '/api/v1/projects/:id/search', (ctx) => engine(`/api/repo/${pid(ctx)}/search`, { query: { q: str(ctx.query.get('q'), 'q', { max: 200 }) } }));

/* --------------------------------------------------------------------- git */

const fetchWarnedAt = new Map<string, number>();

/**
 * Before each run the agent should start from GitHub's latest base branch, Lovable's edits
 * included, so the two never drift apart. Fast-forwards when nothing here is unsent; when both
 * sides have work and git says nothing overlaps, combines them the same way Get latest does.
 * Overlaps are left alone (the Ship screen handles them) and nothing is ever pushed. Returns a
 * line for the owner, or null when there was nothing to say.
 */
async function catchUpWithGitHub(id: string): Promise<{ text: string; changed: boolean } | null> {
  const meta = readMeta(id);
  if (meta.source !== 'github' || !meta.repo || activeRun(id) || isJobRunning(syncKey(id))) return null;
  const base = meta.baseBranch ?? meta.repo.defaultBranch;
  if (!base) return null;
  const dir = projectDir(id);
  try {
    // The engine may still be writing the last run's checkpoint; never git underneath it
    const busy = await engine<{ hasActiveRequests?: boolean }>(`/api/chat/${id}/requests/active`).catch(() => null);
    if (busy?.hasActiveRequests || (await mergeInProgress(dir))) return null;
    try {
      await fetchBase(dir, base, githubToken(), 20_000);
      lastFetched.set(id, Date.now());
    } catch (error) {
      if (Date.now() - (fetchWarnedAt.get(id) ?? 0) < 10 * 60_000) return null;
      fetchWarnedAt.set(id, Date.now());
      return { text: `Couldn't check GitHub for newer changes, so this run works from what's here. ${githubProblem(error)}`, changed: false };
    }
    const status = await branchStatus(dir, base, meta.repo.defaultBranch);
    if (status.behind === 0) return null;
    const count = `${status.behind} new ${status.behind === 1 ? 'change' : 'changes'}`;
    const packages = (merged: { packagesChanged: boolean }) => (merged.packagesChanged ? ' New packages came in, so restart the preview to install them.' : '');
    if (status.ahead === 0 && status.uncommitted.length === 0) {
      const merged = await mergeBase(dir, base);
      audit({ action: 'git.pull', projectId: id, outcome: 'ok', detail: { automatic: true, beforeRun: true, merged: merged.merged, head: merged.head } });
      return { text: `Brought in ${count} from GitHub first, so this builds on the latest ${base}.${packages(merged)}`, changed: true };
    }
    await saveLooseChanges(dir, 'Save workspace changes before getting the latest');
    const conflicts = await predictConflicts(dir, base);
    if (conflicts === null || conflicts.length) {
      const files = conflicts?.length ? ` (${conflicts.slice(0, 2).join(', ')}${conflicts.length > 2 ? ` and ${conflicts.length - 2} more` : ''})` : '';
      return { text: `GitHub has ${count} that overlap work here${files}. This run goes ahead; combine them on the Ship screen before you send.`, changed: false };
    }
    const merged = await mergeBase(dir, base);
    audit({ action: 'git.pull', projectId: id, outcome: 'ok', detail: { automatic: true, beforeRun: true, combined: true, merged: merged.merged, head: merged.head } });
    return { text: `Combined ${count} from GitHub with your work first (nothing overlapped), so this builds on the latest ${base}.${packages(merged)}`, changed: true };
  } catch (error) {
    // A catch-up that can't finish never blocks the run; Get latest explains the details
    console.warn('[gateway] catch-up before run skipped:', (error as Error).message);
    return null;
  }
}

/* GitHub sync. Get latest merges the base branch in; Send pushes straight to the base branch
   (the default, like Lovable) or, for projects set to pull requests, pushes the working branch.
   Never forced, never automatic to GitHub: the only automatic step is a fast-forward pull when
   the workspace has nothing of its own that could be lost. */

const lastFetched = new Map<string, number>();

/** Why talking to GitHub failed, in words the owner can act on */
function githubProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/Authentication failed|could not read Username|terminal prompts disabled|returned error: 40[13]|Permission .* denied|Repository not found/i.test(text)) {
    return "GitHub didn't accept the saved token, or the token can't see this repository. Check GitHub in Connections.";
  }
  if (/timed out/i.test(text)) return 'GitHub took too long to answer. Try again in a moment.';
  return 'Could not reach GitHub just now.';
}
const shipMode = (meta: ReturnType<typeof readMeta>): 'base' | 'branch' => (meta.shipTo === 'branch' ? 'branch' : 'base');
const syncKey = (id: string) => `sync:${id}`;

function githubBase(meta: ReturnType<typeof readMeta>): string {
  if (meta.source !== 'github' || !meta.repo) throw new HttpError(409, 'Only projects imported from GitHub sync with GitHub.', 'not_github');
  const base = meta.baseBranch ?? meta.repo.defaultBranch;
  if (!base) throw new HttpError(409, 'This project has no base branch.', 'no_base');
  return base;
}

async function syncStatus(id: string, refresh: boolean) {
  const meta = readMeta(id);
  const dir = projectDir(id);
  let fetchError: string | null = null;
  let autoUpdated: { count: number; packagesChanged: boolean } | null = null;
  if (refresh && meta.source === 'github' && meta.repo && !isJobRunning(syncKey(id))) {
    const base = githubBase(meta);
    if (Date.now() - (lastFetched.get(id) ?? 0) > 20_000) {
      try {
        await fetchBase(dir, base, githubToken());
        lastFetched.set(id, Date.now());
      } catch (error) {
        fetchError = githubProblem(error);
      }
      if (!fetchError && !activeRun(id)) {
        const before = await branchStatus(dir, base, meta.repo.defaultBranch);
        // Only when nothing here could be lost: no commits of its own and nothing unsaved
        if (before.behind > 0 && before.ahead === 0 && before.uncommitted.length === 0) {
          try {
            const merged = await mergeBase(dir, base);
            autoUpdated = { count: merged.merged, packagesChanged: merged.packagesChanged };
            audit({ action: 'git.pull', projectId: id, outcome: 'ok', detail: { automatic: true, merged: merged.merged, head: merged.head } });
          } catch {
            /* left for the Get latest button, which explains what happened */
          }
        }
      }
    }
  }
  const status = await branchStatus(dir, meta.baseBranch, meta.repo?.defaultBranch ?? null);
  const fetchedAt = lastFetched.get(id);
  const merging = await mergeInProgress(dir);
  // Both sides moved: say now whether bringing GitHub in would conflict, so nobody has to tap to find out
  const conflicts = !merging && status.base && status.behind > 0 && status.ahead > 0 ? await predictConflicts(dir, status.base) : null;
  return {
    ...status,
    merging,
    conflicts,
    mode: shipMode(meta),
    lastFetchedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null,
    fetchError,
    autoUpdated,
    repoUrl: meta.repo?.htmlUrl ?? null,
  };
}

route('GET', '/api/v1/projects/:id/git/status', async (ctx) => syncStatus(pid(ctx), ctx.query.get('refresh') === '1'));

route('PUT', '/api/v1/projects/:id/git/mode', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const mode = str(body.mode, 'mode', { pattern: /^(base|branch)$/ }) as 'base' | 'branch';
  const meta = readMeta(id);
  githubBase(meta);
  writeMeta({ ...meta, shipTo: mode });
  audit({ action: 'git.mode', projectId: id, outcome: 'ok', detail: { mode } });
  return syncStatus(id, false);
});

route('POST', '/api/v1/projects/:id/git/pull', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  const base = githubBase(meta);
  if (activeRun(id)) throw new HttpError(409, 'The agent is still working. Get the latest when it finishes.', 'busy');
  await assertNoMerge(projectDir(id));
  const job = startJob('pull', id, async (log) => {
    const dir = projectDir(id);
    log(`Checking GitHub for new changes on ${base}…`);
    await fetchBase(dir, base, githubToken());
    lastFetched.set(id, Date.now());
    const status = await branchStatus(dir, base, meta.repo!.defaultBranch);
    if (status.behind === 0) {
      log('Already up to date.');
      return { merged: 0, saved: [] };
    }
    const saved = await saveLooseChanges(dir, 'Save workspace changes before getting the latest');
    if (saved.length) log(`Saved ${saved.length} unsaved ${saved.length === 1 ? 'file' : 'files'} first: ${saved.slice(0, 5).join(', ')}`);
    const merged = await mergeBase(dir, base, log);
    return { ...merged, saved };
  }, { exclusiveKey: syncKey(id), detail: { base } });
  return { jobId: job.id };
});
route('GET', '/api/v1/projects/:id/git/diff', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  const dir = projectDir(id);
  const against = ctx.query.get('against') ?? 'base';
  let ref = 'HEAD';
  if (against === 'base' && meta.baseBranch) {
    const status = await branchStatus(dir, meta.baseBranch, meta.repo?.defaultBranch ?? null);
    ref = status.mergeBase ?? 'HEAD';
  } else if (/^[0-9a-f]{7,40}$/.test(against)) {
    ref = against;
  }
  return { ref, ...(await diffAgainst(dir, ref)) };
});
route('GET', '/api/v1/projects/:id/checkpoints', (ctx) => engine(`/api/projects/${pid(ctx)}/history`, { query: { limit: '50' } }));
route('GET', '/api/v1/projects/:id/checkpoints/:sha/diff', (ctx) => {
  if (!/^[0-9a-f]{7,40}$/.test(ctx.params.sha)) throw new HttpError(400, 'Invalid commit', 'invalid');
  return engine(`/api/projects/${pid(ctx)}/history/${ctx.params.sha}/diff`);
});
route('POST', '/api/v1/projects/:id/checkpoints/restore', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const sha = str(body.sha, 'sha', { pattern: /^[0-9a-f]{7,40}$/ });
  if (activeRun(id)) throw new HttpError(409, 'Stop the running agent before restoring.', 'busy');
  const result = await engine(`/api/projects/${id}/history/restore`, { method: 'POST', body: { sha } });
  audit({ action: 'checkpoint.restore', projectId: id, outcome: 'ok', detail: { sha } });
  return result;
});
route('POST', '/api/v1/projects/:id/git/branch', async (ctx) => {
  const id = pid(ctx);
  if (activeRun(id)) throw new HttpError(409, 'Stop the running agent first.', 'busy');
  const body = await readJson(ctx.req);
  const label = str(body.label, 'label', { optional: true, max: 60 }) || 'session';
  const result = await startWorkingBranch(id, label);
  audit({ action: 'git.branch', projectId: id, outcome: 'ok', detail: result });
  return result;
});
route('POST', '/api/v1/projects/:id/git/fetch', async (ctx) => {
  const id = pid(ctx);
  lastFetched.delete(id);
  return syncStatus(id, true);
});

async function pushPlan(id: string) {
  const meta = readMeta(id);
  const base = githubBase(meta);
  if (activeRun(id)) throw new HttpError(409, 'The agent is still working. Send when it finishes.', 'busy');
  const dir = projectDir(id);
  await assertNoMerge(dir);
  const mode = shipMode(meta);
  const branch = await currentBranch(dir);
  const status = await branchStatus(dir, base, meta.repo!.defaultBranch);
  if (mode === 'base') {
    if (status.ahead === 0 && status.uncommitted.length === 0) throw new HttpError(409, `Nothing new to send. GitHub's ${base} already has everything here.`, 'nothing_to_send');
    if (config.gitHost === 'https://github.com' && (await isBranchProtected(meta.repo!.fullName, base).catch(() => false))) {
      throw new HttpError(409, `GitHub only takes pull requests on ${base} for this repository (branch protection is on). Switch Send to "Pull request" on the Ship screen.`, 'base_protected');
    }
    return { meta, base, mode, branch, status, extra: [] as string[] };
  }
  const extra = (await isBranchProtected(meta.repo!.fullName, branch).catch(() => false)) ? [branch] : [];
  if (isProtectedBranch(branch, meta.repo!.defaultBranch, extra)) throw new HttpError(403, `${branch} is protected and is never pushed from the workspace. Start a new working branch.`, 'protected_branch');
  return { meta, base, mode, branch, status, extra };
}

route('POST', '/api/v1/projects/:id/git/push/approval', async (ctx) => {
  const id = pid(ctx);
  const { meta, base, mode, branch, status } = await pushPlan(id);
  const repo = meta.repo!.fullName;
  const changes = (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`;
  if (mode === 'base') {
    return requestApproval('git.push', id, { mode, base, head: status.head }, [
      `Send ${changes(status.ahead)} straight to ${base} on github.com/${repo}.`,
      ...(status.uncommitted.length ? [`Also saves ${status.uncommitted.length} unsaved ${status.uncommitted.length === 1 ? 'file' : 'files'}: ${status.uncommitted.slice(0, 4).join(', ')}${status.uncommitted.length > 4 ? '…' : ''}`] : []),
      ...(status.behind ? [`GitHub has ${changes(status.behind)} this workspace hasn't seen. They're brought in first.`] : ['GitHub is checked for newer changes first and they are brought in.']),
      `Lovable and anything else that follows ${base} picks this up.${meta.vercel ? ' If Vercel deploys ' + base + ' to production, this goes live.' : ''}`,
      'Never forced: nothing on GitHub is overwritten.',
    ], 'push');
  }
  return requestApproval('git.push', id, { mode, branch, head: status.head }, [
    `Push ${branch} to github.com/${repo} for a pull request.`,
    `${changes(status.ahead)} not on ${base} yet.`,
    'Never forced: if GitHub has commits this workspace lacks, nothing is overwritten.',
    `${base} is not touched. Merge the pull request on GitHub.`,
  ], 'push');
});
route('POST', '/api/v1/projects/:id/git/push', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const { meta, base, mode, branch, status, extra } = await pushPlan(id);
  consumeApproval(body.approvalId, body.confirm, 'git.push', id, mode === 'base' ? { mode, base, head: status.head } : { mode, branch, head: status.head });
  const token = githubToken();
  const dir = projectDir(id);
  const job = startJob('push', id, async (log) => {
    const saved = await saveLooseChanges(dir, 'Save workspace changes');
    if (saved.length) log(`Saved ${saved.length} unsaved ${saved.length === 1 ? 'file' : 'files'}: ${saved.slice(0, 5).join(', ')}`);
    if (mode === 'branch') {
      const result = await pushWorkingBranch(dir, meta.repo!.defaultBranch, token, extra, (line) => log(line));
      log(`Pushed ${result.branch} at ${result.head?.slice(0, 7)}.`);
      return { ...result, mode, compareUrl: `${meta.repo!.htmlUrl}/compare/${encodeURIComponent(base)}...${encodeURIComponent(result.branch)}` };
    }
    let merged = 0;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      log(attempt === 1 ? `Checking GitHub for newer changes on ${base}…` : 'GitHub moved on while sending. Getting the newest and trying again…');
      await fetchBase(dir, base, token);
      lastFetched.set(id, Date.now());
      merged += (await mergeBase(dir, base, log)).merged;
      const ahead = Number(await gitOk(dir, ['rev-list', '--count', `origin/${base}..HEAD`])) || 0;
      const marked = await filesWithConflictMarks(dir, base);
      if (marked.length) {
        throw new HttpError(409, `${marked.slice(0, 3).join(', ')}${marked.length > 3 ? ` and ${marked.length - 3} more` : ''} still ${marked.length === 1 ? 'has' : 'have'} conflict marks (<<<<<<<). Nothing was sent. Ask the agent to finish combining ${marked.length === 1 ? 'it' : 'them'}.`, 'conflict_marks', { files: marked });
      }
      if (ahead === 0) {
        log(`GitHub's ${base} already has everything.`);
        return { mode, base, sent: 0, merged, head: status.head, url: `${meta.repo!.htmlUrl}/commits/${encodeURIComponent(base)}` };
      }
      log(`Sending ${ahead} ${ahead === 1 ? 'change' : 'changes'} to ${base}…`);
      const pushed = await pushHeadToBase(dir, base, token, (line) => log(line));
      if (pushed.ok) {
        await git(dir, ['branch', '--quiet', `--set-upstream-to=origin/${base}`]);
        const head = await gitOk(dir, ['rev-parse', 'HEAD']);
        log(`Sent. ${base} on GitHub is now at ${head.slice(0, 7)}.`);
        return { mode, base, sent: ahead, merged, head, url: `${meta.repo!.htmlUrl}/commits/${encodeURIComponent(base)}` };
      }
      if (pushed.reason === 'protected') throw new HttpError(409, `GitHub only takes pull requests on ${base} for this repository (branch protection is on). Switch Send to "Pull request" on the Ship screen.`, 'base_protected');
      if (pushed.reason === 'denied') throw new HttpError(403, "GitHub didn't let the saved token write to this repository. In Connections, use a GitHub token with Contents: Read and write for it. Nothing was sent.", 'push_denied');
      if (pushed.reason === 'failed') throw new HttpError(502, `Send failed: ${pushed.message} (full output in Logs)`, 'push_failed');
    }
    throw new HttpError(409, `GitHub kept changing while sending. Nothing was overwritten. Try again in a minute.`, 'push_rejected');
  }, { exclusiveKey: syncKey(id), detail: { mode, base, branch } });
  return { jobId: job.id };
});

/** After a conflict: start the merge and have the agent combine the marked files. The run's checkpoint finishes the merge. */
route('POST', '/api/v1/projects/:id/git/combine', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  const base = githubBase(meta);
  if (activeRun(id) || isJobRunning(syncKey(id))) throw new HttpError(409, 'Something is still running for this project. Try again when it finishes.', 'busy');
  const dir = projectDir(id);
  await assertNoMerge(dir);
  await saveLooseChanges(dir, 'Save workspace changes before combining with GitHub');
  await fetchBase(dir, base, githubToken());
  lastFetched.set(id, Date.now());
  const { files, merged } = await startMergeForAgent(dir, base);
  audit({ action: 'git.combine', projectId: id, outcome: 'ok', detail: { files, merged } });
  if (merged) return { merged: true, files: [], run: null };
  const prompt = [
    `Combine GitHub's latest ${base} with the work here. These files have conflict marks: ${files.slice(0, 40).join(', ')}${files.length > 40 ? ` and ${files.length - 40} more` : ''}.`,
    `Keep what both sides added. Where they truly contradict, keep GitHub's side (often a Lovable edit) and tell me. Remove every conflict mark, don't run git commands, and make sure it still type-checks.`,
  ].join('\n\n');
  try {
    const run = await startRun(id, { prompt, mode: 'build', agent: meta.settings.agent, model: meta.settings.model, effort: meta.settings.effort });
    return { merged: false, files, run };
  } catch (error) {
    await git(dir, ['merge', '--abort']);
    throw error;
  }
});
route('POST', '/api/v1/projects/:id/git/merge/abort', async (ctx) => {
  const id = pid(ctx);
  if (activeRun(id)) throw new HttpError(409, 'Stop the agent first, then cancel combining.', 'busy');
  const dir = projectDir(id);
  if (!(await mergeInProgress(dir))) return syncStatus(id, false);
  await gitOk(dir, ['merge', '--abort']);
  audit({ action: 'git.merge_abort', projectId: id, outcome: 'ok' });
  return syncStatus(id, false);
});

/** After a conflict: keep GitHub's version and carry on from there. The workspace's own work stays on its old branch. */
route('POST', '/api/v1/projects/:id/git/use-github', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  const base = githubBase(meta);
  if (activeRun(id)) throw new HttpError(409, 'The agent is still working. Try again when it finishes.', 'busy');
  const job = startJob('pull', id, async (log) => {
    const dir = projectDir(id);
    const previous = await currentBranch(dir);
    await assertNoMerge(dir);
    await saveLooseChanges(dir, 'Save workspace changes before switching to GitHub\'s version');
    await fetchBase(dir, base, githubToken());
    lastFetched.set(id, Date.now());
    const result = await startWorkingBranch(id, 'from-github');
    log(`Now on GitHub's latest ${base}. Your earlier work is kept on ${previous}.`);
    audit({ action: 'git.use_github', projectId: id, outcome: 'ok', detail: { previous, ...result } });
    return { previous, ...result };
  }, { exclusiveKey: syncKey(id), detail: { base } });
  return { jobId: job.id };
});

route('POST', '/api/v1/projects/:id/git/pull-request', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const meta = readMeta(id);
  if (!meta.repo) throw new HttpError(409, 'Not a GitHub project', 'not_github');
  const branch = await currentBranch(projectDir(id));
  const title = str(body.title, 'title', { max: 200 });
  const description = str(body.body, 'body', { optional: true, max: 20_000 });
  const pr = await openPullRequest(meta.repo.fullName, branch, meta.baseBranch ?? meta.repo.defaultBranch, title, `${description}\n\nOpened as a draft from the private workspace.`);
  audit({ action: 'github.pull_request', projectId: id, outcome: 'ok', detail: { branch, pr } });
  return pr;
});

/* ----------------------------------------------------------------- preview */

async function previewStatus(ctx: Ctx, id: string) {
  const status = await engine<{ url?: string | null; port?: number | null; status?: string }>(`/api/projects/${id}/preview/status`);
  const port = typeof status.port === 'number' ? status.port : status.url ? Number(new URL(status.url).port) : null;
  let proxyUrl: string | null = null;
  if (port && (status.status === 'running' || status.status === 'starting')) {
    const proxyPort = await ensurePreviewProxy(id, port);
    proxyUrl = `${previewOrigin(ctx.req, proxyPort)}/`;
  } else if (previewProxyPort(id)) {
    closePreviewProxy(id);
  }
  return { ...status, url: proxyUrl, enginePort: port };
}
route('GET', '/api/v1/projects/:id/preview', (ctx) => previewStatus(ctx, pid(ctx)));
route('POST', '/api/v1/projects/:id/preview/start', async (ctx) => {
  const id = pid(ctx);
  await engine(`/api/projects/${id}/preview/start`, { method: 'POST', timeoutMs: 15 * 60_000 });
  return previewStatus(ctx, id);
});
route('POST', '/api/v1/projects/:id/preview/stop', async (ctx) => {
  const id = pid(ctx);
  closePreviewProxy(id);
  return engine(`/api/projects/${id}/preview/stop`, { method: 'POST' });
});
route('GET', '/api/v1/projects/:id/preview/logs', (ctx) => engine(`/api/projects/${pid(ctx)}/preview/logs`));
route('POST', '/api/v1/projects/:id/install', (ctx) => engine(`/api/projects/${pid(ctx)}/install-dependencies`, { method: 'POST', timeoutMs: 15 * 60_000 }));
route('POST', '/api/v1/projects/:id/diagnostics/typecheck', (ctx) => engine(`/api/projects/${pid(ctx)}/check`, { method: 'POST', timeoutMs: 180_000 }));

/* ------------------------------------------------------------------ Vercel */

function vercelTeam() {
  return readSetting('vercel.teamId');
}
route('GET', '/api/v1/projects/:id/vercel', async (ctx) => {
  const id = pid(ctx);
  const meta = readMeta(id);
  if (!vercelToken()) return { connected: false, linked: null, deployments: [] };
  const deployments = meta.vercel ? await listDeployments(meta.vercel.projectId, meta.vercel.teamId) : [];
  return { connected: true, linked: meta.vercel, deployments };
});
route('GET', '/api/v1/vercel/projects', async ({ query }) => ({ projects: await listVercelProjects(vercelTeam(), query.get('q') ?? '') }));
route('POST', '/api/v1/projects/:id/vercel/link', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const meta = readMeta(id);
  if (!meta.repo) throw new HttpError(409, 'Vercel deploys from GitHub; import the project from GitHub first.', 'not_github');
  const teamId = vercelTeam();
  const project = body.create === true
    ? await createVercelProject(str(body.name, 'name', { max: 100, pattern: /^[a-z0-9._-]+$/ }), meta.repo.fullName, null, teamId)
    : await getVercelProject(str(body.projectId, 'projectId', { max: 100 }), teamId);
  if (project.link?.repo && `${project.link.org}/${project.link.repo}`.toLowerCase() !== meta.repo.fullName.toLowerCase()) {
    throw new HttpError(409, `That Vercel project builds ${project.link.org}/${project.link.repo}, not ${meta.repo.fullName}.`, 'mismatch');
  }
  writeMeta({ ...meta, vercel: { projectId: project.id, projectName: project.name, teamId, linkedAt: new Date().toISOString() } });
  audit({ action: 'vercel.link', projectId: id, outcome: 'ok', detail: { vercelProject: project.name } });
  return { linked: readMeta(id).vercel };
});

async function deployPlan(id: string, target: 'preview' | 'production') {
  const meta = readMeta(id);
  if (!meta.repo || !meta.vercel) throw new HttpError(409, 'Link a Vercel project first.', 'not_linked');
  const dir = projectDir(id);
  const base = meta.baseBranch ?? meta.repo.defaultBranch;
  // Sending straight to main means main is what is on GitHub, so previews build main too
  const ref = target === 'production' ? meta.repo.defaultBranch : shipMode(meta) === 'base' ? base : await currentBranch(dir);
  if (target === 'preview') {
    const status = await branchStatus(dir, base, meta.repo.defaultBranch);
    if (shipMode(meta) === 'base') {
      if (status.ahead > 0) throw new HttpError(409, `Send your changes to ${base} first. Vercel builds what is on GitHub.`, 'not_pushed');
    } else if (status.upstream === null || (status.unpushed ?? 0) > 0) {
      throw new HttpError(409, 'Push the working branch first. Vercel builds what is on GitHub.', 'not_pushed');
    }
  }
  return { meta, ref };
}
route('POST', '/api/v1/projects/:id/vercel/deploy/approval', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const target = body.target === 'production' ? 'production' : 'preview';
  const { meta, ref } = await deployPlan(id, target);
  const summary = target === 'production'
    ? [`PRODUCTION deploy of ${meta.repo!.fullName}@${ref} to Vercel project ${meta.vercel!.projectName}.`, `Production ships ${ref} exactly as it is on GitHub: merge your pull request there first.`, 'Live visitors get this build as soon as it is ready.']
    : [`Preview deploy of ${meta.repo!.fullName}@${ref} to Vercel project ${meta.vercel!.projectName}.`, 'Creates a separate preview URL. Production is not affected.'];
  return requestApproval(target === 'production' ? 'vercel.deploy_production' : 'vercel.deploy_preview', id, { ref, target }, summary, target === 'production' ? `deploy ${meta.vercel!.projectName} to production` : 'deploy preview');
});
route('POST', '/api/v1/projects/:id/vercel/deploy', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const target = body.target === 'production' ? 'production' : 'preview';
  const { meta, ref } = await deployPlan(id, target);
  consumeApproval(body.approvalId, body.confirm, target === 'production' ? 'vercel.deploy_production' : 'vercel.deploy_preview', id, { ref, target });
  const job = startJob(`deploy-${target}`, id, async (log) => {
    const repoId = await githubRepoId(meta.repo!.fullName, githubToken());
    let deployment = await deployFromGit({ name: meta.vercel!.projectName, repoId }, ref, target, meta.vercel!.teamId);
    log(`Deployment ${deployment.id} created (${deployment.state}). ${deployment.url ?? ''}`);
    const deadline = Date.now() + 20 * 60_000;
    while (!['READY', 'ERROR', 'CANCELED'].includes(deployment.state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      deployment = await getDeployment(deployment.id, meta.vercel!.teamId);
      log(`State: ${deployment.state}`);
    }
    if (deployment.state !== 'READY') throw new Error(`Deployment ended in ${deployment.state}${deployment.errorMessage ? `: ${deployment.errorMessage}` : ''}`);
    return deployment;
  }, { exclusiveKey: `deploy:${id}`, detail: { target, ref } });
  return { jobId: job.id };
});

/* ---------------------------------------------------------------- database */

route('GET', '/api/v1/projects/:id/database', (ctx) => databaseInfo(pid(ctx)));
route('PUT', '/api/v1/projects/:id/database/target', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  setTarget(id, {
    url: str(body.url, 'url', { optional: true, max: 200 }) || undefined,
    serviceKey: str(body.serviceKey, 'serviceKey', { optional: true, max: 2000 }) || undefined,
    dbUrl: str(body.dbUrl, 'dbUrl', { optional: true, max: 2000 }) || undefined,
    clear: body.clear === true,
  });
  audit({ action: 'database.target', projectId: id, outcome: 'ok', detail: { url: body.url ?? null, serviceKeySet: Boolean(body.serviceKey), dbUrlSet: Boolean(body.dbUrl), cleared: body.clear === true } });
  return databaseInfo(id);
});
route('POST', '/api/v1/projects/:id/database/sources', async (ctx) => {
  const id = pid(ctx);
  const source = await uploadSource(id, ctx.req, String(ctx.req.headers['x-filename'] ?? ''));
  audit({ action: 'database.upload', projectId: id, outcome: 'ok', detail: { sourceId: source.id, kind: source.kind, bytes: source.bytes, sha256: source.sha256 } });
  return { source };
}, true);
route('POST', '/api/v1/projects/:id/database/sources/from-link', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const url = str(body.url, 'url', { max: 8000 });
  const host = (() => { try { return new URL(url).hostname; } catch { return null; } })();
  const job = startJob('database-download', id, async (log) => {
    const { source } = await downloadSource(id, url, log);
    audit({ action: 'database.download', projectId: id, outcome: 'ok', detail: { host, sourceId: source.id, kind: source.kind, bytes: source.bytes, sha256: source.sha256 } });
    return { sourceId: source.id, kind: source.kind, bytes: source.bytes };
  }, { exclusiveKey: `database:${id}`, detail: { host } });
  return { jobId: job.id };
});
route('POST', '/api/v1/projects/:id/database/sources/:source/use', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const passphrase = body.passphrase === undefined || body.passphrase === '' ? null : str(body.passphrase, 'passphrase', { max: 500 });
  const result = useKitBackup(id, kitSourceDir(id, ctx.params.source), passphrase);
  audit({ action: 'database.use_kit_backup', projectId: id, outcome: 'ok', detail: { sourceId: ctx.params.source, unlocked: result.unlocked, secrets: result.secrets, files: result.files } });
  return result;
});
route('DELETE', '/api/v1/projects/:id/database/sources/:source', (ctx) => {
  deleteSource(pid(ctx), ctx.params.source);
  return { deleted: true };
});
route('POST', '/api/v1/projects/:id/database/steps/:step/approval', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const sourceId = typeof body.sourceId === 'string' ? body.sourceId : null;
  const step = ctx.params.step;
  const { summary, phrase } = planStep(id, step, sourceId);
  return requestApproval(step === 'apply_migrations' ? 'database.apply_migrations' : 'database.restore', id, { step, sourceId }, summary, phrase);
});
route('POST', '/api/v1/projects/:id/database/steps/:step', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  const sourceId = typeof body.sourceId === 'string' ? body.sourceId : null;
  const step = ctx.params.step;
  planStep(id, step, sourceId);
  consumeApproval(body.approvalId, body.confirm, step === 'apply_migrations' ? 'database.apply_migrations' : 'database.restore', id, { step, sourceId });
  const job = startJob(`database-${step}`, id, (log) => runStep(id, step, sourceId, log), { exclusiveKey: `database:${id}`, detail: { step, sourceId } });
  return { jobId: job.id };
});
route('POST', '/api/v1/projects/:id/database/verify', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  return { tables: await verifyRows(id, str(body.sourceId, 'sourceId', { max: 60 })) };
});

/* ---------------------------------------------------------------- FAILSAFE capture */

const CAPTURE_ACTIONS = {
  secrets: 'database.copy_secrets',
  storage: 'database.copy_storage',
  functions: 'database.deploy_functions',
} as const;
type CaptureAction = keyof typeof CAPTURE_ACTIONS;
const captureAction = (value: string): CaptureAction => {
  if (!(value in CAPTURE_ACTIONS)) throw new HttpError(404, 'Unknown capture action', 'not_found');
  return value as CaptureAction;
};
const nameList = (value: unknown): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) throw new HttpError(400, 'names must be a list', 'invalid');
  return [...new Set(value.map((item) => str(item, 'name', { max: 200, pattern: /^[A-Za-z0-9_.-]+$/ })))].sort();
};
function planCapture(id: string, what: CaptureAction, names: string[]) {
  if (what === 'secrets') return planSecretsCopy(id, names);
  if (what === 'storage') return planStorageCopy(id);
  return planDeploy(id, names);
}

route('GET', '/api/v1/projects/:id/capture', (ctx) => {
  const id = pid(ctx);
  return { ...captureInfo(id), functions: deployableFunctions(id) };
});
route('POST', '/api/v1/projects/:id/capture/start', (ctx) => {
  const id = pid(ctx);
  const info = startCapture(id);
  audit({ action: 'capture.start', projectId: id, outcome: 'ok', detail: { sessionId: info.session?.sessionId, functionUrl: info.session?.functionUrl } });
  return { ...info, functions: deployableFunctions(id) };
});
route('PUT', '/api/v1/projects/:id/capture', async (ctx) => {
  const id = pid(ctx);
  const body = await readJson(ctx.req);
  return { ...setFunctionUrl(id, str(body.functionUrl, 'functionUrl', { max: 500 })), functions: deployableFunctions(id) };
});
route('POST', '/api/v1/projects/:id/capture/read', (ctx) => {
  const id = pid(ctx);
  const job = startJob('capture-read', id, async (log) => {
    const read = await readEverything(id, log);
    return { secrets: read.secretNames.length, objects: read.objects, database: Boolean(read.database) };
  }, { exclusiveKey: `database:${id}` });
  return { jobId: job.id };
});
route('POST', '/api/v1/projects/:id/capture/storage/verify', async (ctx) => ({ buckets: await verifyStorage(pid(ctx)) }));
route('POST', '/api/v1/projects/:id/capture/end', (ctx) => {
  const id = pid(ctx);
  audit({ action: 'capture.end', projectId: id, outcome: 'ok' });
  return { ...endCapture(id), functions: deployableFunctions(id) };
});
route('POST', '/api/v1/projects/:id/capture/:what/approval', async (ctx) => {
  const id = pid(ctx);
  const what = captureAction(ctx.params.what);
  const body = await readJson(ctx.req);
  const names = nameList(body.names);
  const { summary, phrase } = planCapture(id, what, names);
  return requestApproval(CAPTURE_ACTIONS[what], id, { what, names }, summary, phrase);
});
route('POST', '/api/v1/projects/:id/capture/:what', async (ctx) => {
  const id = pid(ctx);
  const what = captureAction(ctx.params.what);
  const body = await readJson(ctx.req);
  const names = nameList(body.names);
  planCapture(id, what, names);
  consumeApproval(body.approvalId, body.confirm, CAPTURE_ACTIONS[what], id, { what, names });
  const job = startJob(`capture-${what}`, id, (log) => (what === 'secrets' ? copySecrets(id, names, log) : what === 'storage' ? copyStorage(id, log) : deployFunctions(id, names, log)), { exclusiveKey: `database:${id}`, detail: { what, count: names.length } });
  return { jobId: job.id };
});

route('GET', '/api/v1/failsafe-kit', async () => ({ prompts: await kitPrompts(), wireUpPrompt: WIRE_UP_PROMPT }));
route('POST', '/api/v1/projects/:id/failsafe-kit/install', async (ctx) => {
  const id = pid(ctx);
  const result = await installKitInRepo(id);
  audit({ action: 'failsafe_kit.install', projectId: id, outcome: 'ok', detail: { branch: result.branch, commit: result.commit } });
  return result;
});
route('PUT', '/api/v1/settings/supabase-token', async (ctx) => {
  const body = await readJson(ctx.req);
  const token = str(body.token, 'token', { max: 500 }).trim();
  if (!/^sbp_[A-Za-z0-9_]{20,}$/.test(token)) throw new HttpError(400, 'That does not look like a Supabase access token (they start with sbp_).', 'invalid');
  setSecret('supabase.accessToken', token);
  audit({ action: 'settings.supabase_token', outcome: 'ok', detail: { set: true } });
  return secretInfo('supabase.accessToken');
});
route('DELETE', '/api/v1/settings/supabase-token', () => {
  deleteSecret('supabase.accessToken');
  audit({ action: 'settings.supabase_token', outcome: 'ok', detail: { set: false } });
  return secretInfo('supabase.accessToken');
});

/* ---------------------------------------------------------------- jobs */

route('GET', '/api/v1/jobs/:job', (ctx) => getJob(ctx.params.job));
route('GET', '/api/v1/jobs', (ctx) => ({ jobs: listJobs(ctx.query.get('projectId') ?? undefined) }));

/* ---------------------------------------------------------------- dispatch */

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET';
  try {
    if (url.pathname === '/api/v1/auth/session' && method === 'GET') {
      const principal = authenticate(req);
      return sendJson(res, 200, { authenticated: Boolean(principal), ownerConfigured: ownerConfigured(), engine: { ok: engineHealth().ok } });
    }
    if (url.pathname === '/api/v1/auth/login' && method === 'POST') {
      if (req.headers['x-workbench'] !== '1') throw new HttpError(403, 'Missing X-Workbench header', 'csrf');
      const body = await readJson(req, 4096);
      login(req, res, String(body.passphrase ?? ''));
      return sendJson(res, 200, { authenticated: true });
    }
    if (url.pathname === '/api/v1/auth/logout' && method === 'POST') {
      logout(req, res);
      return sendJson(res, 200, { authenticated: false });
    }

    const principal = authenticate(req);
    if (!principal) throw new HttpError(401, 'Sign in required', 'unauthenticated');
    if (method !== 'GET' && method !== 'HEAD') assertSameOriginWrite(req, principal);

    for (const candidate of routes) {
      if (candidate.method !== method) continue;
      const match = candidate.pattern.exec(url.pathname);
      if (!match) continue;
      const params: Record<string, string> = {};
      candidate.keys.forEach((key, index) => {
        try {
          params[key] = decodeURIComponent(match[index + 1]);
        } catch {
          throw new HttpError(400, 'Malformed address', 'bad_path');
        }
      });
      const result = await candidate.handler({ req, res, params, query: url.searchParams, principal });
      if (!candidate.raw || result !== undefined) {
        if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
      }
      return;
    }
    throw new HttpError(404, 'No such endpoint', 'not_found');
  } catch (error) {
    if (error instanceof HttpError) {
      return sendJson(res, error.status, { error: error.message, code: error.code, details: error.details ?? null });
    }
    console.error('[gateway] unhandled', error);
    return sendJson(res, 500, { error: 'Internal error', code: 'internal' });
  }
}

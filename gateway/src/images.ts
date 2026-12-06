/**
 * Image Studio: text to image through the owner's own Cloudflare Workers AI account, which
 * includes a free daily allowance (FLUX.1 [schnell]). The API token is stored encrypted like
 * the GitHub and Vercel tokens and is never sent to the browser. Generated images stay on the
 * dev machine until the owner saves one into a project, which commits it as its own change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { audit } from './audit.js';
import { currentBranch, gitOk, isProtectedBranch } from './git.js';
import { projectDir, readMeta } from './projects.js';
import { deleteSecret, getSecret, secretInfo, setSecret } from './secrets.js';
import { HttpError, newId, readJsonFile, writeJsonFile } from './util.js';

export const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const KEEP = 120;
const ACCOUNT = /^[a-f0-9]{32}$/;

export interface StudioImage {
  id: string;
  prompt: string;
  steps: number;
  bytes: number;
  createdAt: string;
  savedTo: string | null;
}

const settingsFile = () => path.join(config.dataDir, 'settings.json');
const imageDir = (projectId: string) => path.join(config.dataDir, 'images', projectId);
const indexFile = (projectId: string) => path.join(imageDir(projectId), 'index.json');

export function cloudflareAccount(): string | null {
  return readJsonFile<Record<string, string>>(settingsFile(), {})['cloudflare.account'] ?? null;
}

export function cloudflareStatus(): { set: boolean; updatedAt: string | null; account: string | null } {
  const info = secretInfo('cloudflare.token');
  const account = cloudflareAccount();
  return { set: info.set && Boolean(account), updatedAt: info.updatedAt, account: account ? `${account.slice(0, 4)}…${account.slice(-4)}` : null };
}

async function cloudflare(pathname: string, token: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}) {
  let res: Response;
  try {
    res = await fetch(`${config.cloudflareApi}${pathname}`, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
    });
  } catch (error) {
    throw new HttpError(502, `Could not reach Cloudflare: ${(error as Error).message}`, 'cloudflare_unreachable');
  }
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, ok: res.ok, json };
}

function cloudflareReason(json: any, status: number): string {
  return String(json?.errors?.[0]?.message ?? json?.error ?? `HTTP ${status}`).replace(/\s+/g, ' ').slice(0, 160);
}

function cloudflareMessage(json: any, status: number): string {
  const raw = cloudflareReason(json, status);
  if (status === 401 || status === 403 || /auth|token|permission/i.test(raw)) return `Cloudflare refused the token (it said: ${raw}). It needs the "Workers AI: Read" and "Workers AI: Edit" permissions for this account.`;
  if (status === 429 || /neuron|daily|limit|quota|exceeded/i.test(raw)) return 'Today’s free Cloudflare allowance is used up. It resets at midnight UTC (6pm in Abilene during standard time).';
  return `Cloudflare said: ${raw}`;
}

const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/g;

/** Finds the Account ID in what was pasted: the bare code, or a dashboard link that contains it */
export function pickAccountId(input: unknown): string {
  const text = String(input ?? '').replace(INVISIBLE, '').trim().toLowerCase();
  if (ACCOUNT.test(text)) return text;
  const found = text.match(/(?:^|[^a-f0-9])([a-f0-9]{32})(?![a-f0-9])/);
  if (found) return found[1];
  if (!text) throw new HttpError(400, 'Paste your Cloudflare Account ID.', 'invalid');
  throw new HttpError(400, `The Account ID is a 32-character code of numbers and the letters a to f. What was pasted is ${text.length} characters${/[g-z]/.test(text) ? ' and has other letters in it' : ''}. Find it on the Workers AI page or the right side of your account home.`, 'invalid');
}

/**
 * Finds the API token in what was pasted. People often copy the whole test command Cloudflare
 * shows after creating a token, or pick up a space or invisible character, so the token is pulled
 * out of the text instead of refusing it. Every refusal says what was wrong without echoing it.
 */
export function pickCloudflareToken(input: unknown): string {
  const text = String(input ?? '').replace(INVISIBLE, '').trim();
  if (!text) throw new HttpError(400, 'Paste the API token.', 'invalid');
  const scannable = text.match(/\bcf(ut|at|k|oat|ast)_[A-Za-z0-9_-]{30,}/);
  if (scannable) {
    if (scannable[1] === 'k') throw new HttpError(400, 'That is your Global API Key (it starts with cfk_), which can do everything on your account. Make an API token instead: My Profile, API Tokens, Create Token, Workers AI template. It starts with cfut_.', 'invalid');
    if (scannable[1] === 'ast' || scannable[1] === 'oat') throw new HttpError(400, 'That is a different kind of Cloudflare key. Make an API token: My Profile, API Tokens, Create Token, Workers AI template. It starts with cfut_.', 'invalid');
    return scannable[0];
  }
  const bearer = text.match(/Bearer\s+([A-Za-z0-9_-]{20,})/i);
  if (bearer) return bearer[1];
  if (/^[A-Za-z0-9_-]{20,200}$/.test(text)) {
    if (/^[a-f0-9]{32}$/i.test(text)) throw new HttpError(400, 'That looks like an ID (32 letters and numbers), not the token. After you create the token, Cloudflare shows it once with a Copy button. Copy that one. It starts with cfut_.', 'invalid');
    if (/^[a-f0-9]{37}$/i.test(text)) throw new HttpError(400, 'That looks like your Global API Key, which can do everything on your account. Make an API token instead: My Profile, API Tokens, Create Token, Workers AI template.', 'invalid');
    return text;
  }
  const words = text.split(/\s+/).filter((word) => /^[A-Za-z0-9_-]{30,200}$/.test(word));
  if (words.length === 1) return words[0];
  if (text.length < 20) throw new HttpError(400, `That is only ${text.length} characters. A Cloudflare API token is about 40 to 55, so part of it may be missing. Copy it again with the Copy button.`, 'invalid');
  if (text.length > 200) throw new HttpError(400, `That is ${text.length} characters, much longer than a token (about 40 to 55). Copy only the token itself, not the page or the test command.`, 'invalid');
  throw new HttpError(400, 'That has spaces or symbols a token never has, so more than the token was copied. Copy only the token. New tokens start with cfut_.', 'invalid');
}

/** Saves the connection after checking the token can reach Workers AI on that account */
export async function connectCloudflare(accountId: unknown, token: unknown): Promise<ReturnType<typeof cloudflareStatus>> {
  if (token === null) {
    deleteSecret('cloudflare.token');
    const all = readJsonFile<Record<string, string>>(settingsFile(), {});
    delete all['cloudflare.account'];
    writeJsonFile(settingsFile(), all);
    audit({ action: 'settings.cloudflare.disconnect', outcome: 'ok' });
    return cloudflareStatus();
  }
  const account = pickAccountId(accountId);
  const secret = pickCloudflareToken(token);
  const check = await cloudflare(`/accounts/${account}/ai/models/search?per_page=1`, secret);
  if (!check.ok || check.json?.success === false) {
    audit({ action: 'settings.cloudflare.connect', outcome: 'failed', detail: { status: check.status, reason: cloudflareReason(check.json, check.status) } });
    if (check.status === 401 || check.status === 403 || /auth/i.test(cloudflareReason(check.json, check.status))) {
      // Tell apart a token Cloudflare doesn't know from one that can't reach this account's Workers AI
      const verify = await cloudflare(secret.startsWith('cfat_') ? `/accounts/${account}/tokens/verify` : '/user/tokens/verify', secret).catch(() => null);
      if (verify && (verify.status === 401 || verify.json?.success === false)) {
        throw new HttpError(400, `Cloudflare doesn't recognize this token (it said: ${cloudflareReason(verify.json, verify.status)}). It may have been deleted or rolled, or only part of it was copied. Create a new one and copy it with the Copy button.`, 'cloudflare_refused');
      }
      if (verify?.ok && verify.json?.result?.status && verify.json.result.status !== 'active') {
        throw new HttpError(400, `The token is ${verify.json.result.status} on Cloudflare. Turn it back on, or create a new one.`, 'cloudflare_refused');
      }
      if (verify?.ok) {
        throw new HttpError(400, `The token works, but it can't use Workers AI on account ${account.slice(0, 4)}…${account.slice(-4)}. Either the Account ID is from a different account, or the token is missing the "Workers AI: Read" and "Workers AI: Edit" permissions. The Workers AI template sets both.`, 'cloudflare_refused');
      }
    }
    if (check.status === 404 || /account|identifier/i.test(cloudflareReason(check.json, check.status))) {
      throw new HttpError(400, `Cloudflare couldn't find that account (it said: ${cloudflareReason(check.json, check.status)}). Check the Account ID.`, 'cloudflare_refused');
    }
    throw new HttpError(400, cloudflareMessage(check.json, check.status), 'cloudflare_refused');
  }
  setSecret('cloudflare.token', secret);
  const all = readJsonFile<Record<string, string>>(settingsFile(), {});
  all['cloudflare.account'] = account;
  writeJsonFile(settingsFile(), all);
  audit({ action: 'settings.cloudflare.connect', outcome: 'ok' });
  return cloudflareStatus();
}

export function listImages(projectId: string): StudioImage[] {
  return readJsonFile<StudioImage[]>(indexFile(projectId), []);
}

function writeIndex(projectId: string, images: StudioImage[]) {
  fs.mkdirSync(imageDir(projectId), { recursive: true, mode: 0o700 });
  writeJsonFile(indexFile(projectId), images);
}

export function imageFile(projectId: string, imageId: string): string {
  if (!/^img_[A-Za-z0-9_-]{6,40}$/.test(imageId)) throw new HttpError(400, 'Unknown image', 'invalid');
  const file = path.join(imageDir(projectId), `${imageId}.jpg`);
  if (!fs.existsSync(file)) throw new HttpError(404, 'That image is gone.', 'not_found');
  return file;
}

const isImage = (bytes: Buffer) =>
  (bytes[0] === 0xff && bytes[1] === 0xd8) || bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || bytes.subarray(8, 12).toString() === 'WEBP';

export async function generateImage(projectId: string, promptInput: unknown, stepsInput: unknown): Promise<StudioImage> {
  const token = getSecret('cloudflare.token');
  const account = cloudflareAccount();
  if (!token || !account) throw new HttpError(412, 'Connect Cloudflare first: More, then Connections.', 'cloudflare_not_connected');
  const prompt = String(promptInput ?? '').trim();
  if (!prompt) throw new HttpError(400, 'Describe the image first.', 'invalid');
  if (prompt.length > 2048) throw new HttpError(400, 'Keep the description under 2,048 characters.', 'invalid');
  const steps = Math.max(1, Math.min(8, Math.round(Number(stepsInput) || 4)));
  const result = await cloudflare(`/accounts/${account}/ai/run/${IMAGE_MODEL}`, token, { method: 'POST', body: { prompt, steps }, timeoutMs: 120_000 });
  const encoded = result.json?.result?.image;
  if (!result.ok || typeof encoded !== 'string') {
    audit({ action: 'image.generate', projectId, outcome: 'failed', detail: { status: result.status } });
    throw new HttpError(result.status === 429 ? 429 : 502, cloudflareMessage(result.json, result.status), 'image_failed');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 100 || bytes.length > 12 * 1024 * 1024 || !isImage(bytes)) throw new HttpError(502, 'Cloudflare sent back something that is not an image.', 'image_failed');
  const image: StudioImage = { id: newId('img'), prompt, steps, bytes: bytes.length, createdAt: new Date().toISOString(), savedTo: null };
  fs.mkdirSync(imageDir(projectId), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(imageDir(projectId), `${image.id}.jpg`), bytes, { mode: 0o600 });
  const images = [image, ...listImages(projectId)];
  for (const old of images.slice(KEEP)) fs.rmSync(path.join(imageDir(projectId), `${old.id}.jpg`), { force: true });
  writeIndex(projectId, images.slice(0, KEEP));
  audit({ action: 'image.generate', projectId, outcome: 'ok', detail: { id: image.id, steps, bytes: bytes.length } });
  return image;
}

export function deleteImage(projectId: string, imageId: string) {
  const file = imageFile(projectId, imageId);
  fs.rmSync(file, { force: true });
  writeIndex(projectId, listImages(projectId).filter((image) => image.id !== imageId));
  return { deleted: true };
}

/** Where an image may be saved inside a project: a plain relative .jpg path, never .git, never outside */
export function safeImagePath(projectId: string, input: unknown): { rel: string; full: string } {
  const rel = path.posix.normalize(String(input ?? '').trim().replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!rel || rel.length > 200 || !/^[A-Za-z0-9._\-/]+$/.test(rel) || rel.startsWith('/') || rel.split('/').some((part) => part === '..' || part === '' || part === '.git') || !/\.(jpe?g)$/i.test(rel)) {
    throw new HttpError(400, 'Use a path inside the project ending in .jpg, like public/images/hero.jpg', 'invalid');
  }
  const root = fs.realpathSync(projectDir(projectId));
  const full = path.join(root, rel);
  // Refuse paths that leave the project through a symlinked folder
  let parent = path.dirname(full);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const real = fs.realpathSync(parent);
  if (real !== root && !real.startsWith(root + path.sep)) throw new HttpError(400, 'That folder leads outside the project.', 'invalid');
  return { rel, full };
}

export async function saveImageToProject(projectId: string, imageId: string, targetPath: unknown, overwrite: boolean, busy: boolean) {
  if (busy) throw new HttpError(409, 'An agent is running. Save after it finishes so its checkpoint stays clean.', 'busy');
  const source = imageFile(projectId, imageId);
  const { rel, full } = safeImagePath(projectId, targetPath);
  if (fs.existsSync(full) && !overwrite) throw new HttpError(409, `${rel} already exists. Choose Replace to overwrite it.`, 'exists');
  if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) throw new HttpError(400, 'That path is a link; pick another.', 'invalid');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.copyFileSync(source, full);
  let commit: string | null = null;
  const meta = readMeta(projectId);
  const dir = projectDir(projectId);
  if (meta.source === 'github' && !isProtectedBranch(await currentBranch(dir), meta.repo?.defaultBranch ?? null)) {
    await gitOk(dir, ['add', '--', rel]);
    if (await gitOk(dir, ['diff', '--cached', '--name-only', '--', rel])) {
      await gitOk(dir, ['commit', '-q', '-m', `Add image ${rel}`, '--', rel]);
      commit = await gitOk(dir, ['rev-parse', 'HEAD']);
    }
  }
  writeIndex(projectId, listImages(projectId).map((image) => (image.id === imageId ? { ...image, savedTo: rel } : image)));
  audit({ action: 'image.save', projectId, outcome: 'ok', detail: { id: imageId, path: rel, commit } });
  return { path: rel, commit };
}

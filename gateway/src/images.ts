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

function cloudflareMessage(json: any, status: number): string {
  const raw = String(json?.errors?.[0]?.message ?? json?.error ?? `Cloudflare answered ${status}`).slice(0, 300);
  if (status === 401 || status === 403 || /auth|token|permission/i.test(raw)) return 'Cloudflare refused the token. It needs the "Workers AI: Read" and "Workers AI: Edit" permissions for this account.';
  if (status === 429 || /neuron|daily|limit|quota|exceeded/i.test(raw)) return 'Today’s free Cloudflare allowance is used up. It resets at midnight UTC (6pm in Abilene during standard time).';
  return raw;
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
  const account = String(accountId ?? '').trim().toLowerCase();
  const secret = String(token ?? '').trim();
  if (!ACCOUNT.test(account)) throw new HttpError(400, 'The account ID is the 32-character code on your Cloudflare dashboard (Workers AI page, or the right side of the account home).', 'invalid');
  if (secret.length < 20 || secret.length > 200 || /\s/.test(secret)) throw new HttpError(400, 'That does not look like a Cloudflare API token.', 'invalid');
  const check = await cloudflare(`/accounts/${account}/ai/models/search?per_page=1`, secret);
  if (!check.ok || check.json?.success === false) throw new HttpError(400, cloudflareMessage(check.json, check.status), 'cloudflare_refused');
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

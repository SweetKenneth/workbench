/**
 * Skills: reusable playbooks the agent applies when a request matches their description.
 *
 * Lovable exports workspace skills as .zip files in the same SKILL.md format Claude uses, so
 * they can be brought over as they are. Installed skills live in one local plugin folder that
 * the engine loads into Claude Code runs (WORKBENCH_AGENT_PLUGIN_DIR); agents can read them but
 * never write them.
 *
 * Archives are checked before anything is kept: no links, no paths that climb out, at most 200
 * files of 1 MB each and 10 MB in all.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { HttpError } from './util.js';

const run = promisify(execFile);
export const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_FILES = 200;
const MAX_FILE = 1024 * 1024;
const MAX_TOTAL = 10 * 1024 * 1024;
const MAX_SKILL_MD = 100_000;

export const pluginDir = () => path.resolve(process.env.WORKBENCH_AGENT_PLUGIN_DIR || path.join(config.repoRoot, 'data', 'agent-plugin'));
const skillsDir = () => path.join(pluginDir(), 'skills');

export interface SkillInfo {
  name: string;
  description: string;
  files: number;
  bytes: number;
  updatedAt: string;
}

function ensurePlugin() {
  fs.mkdirSync(path.join(pluginDir(), '.claude-plugin'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(skillsDir(), { recursive: true, mode: 0o700 });
  const manifest = path.join(pluginDir(), '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifest)) {
    fs.writeFileSync(manifest, `${JSON.stringify({ name: 'command-handler', version: '1.0.0', description: 'Skills installed in Command Handler' }, null, 2)}\n`, { mode: 0o600 });
  }
}

/** name and description from SKILL.md frontmatter (simple YAML: key: value, plus > and | blocks) */
export function readFrontmatter(markdown: string): { name: string | null; description: string | null } {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return { name: null, description: null };
  const end = lines.indexOf('---', 1);
  const block = lines.slice(1, end === -1 ? Math.min(lines.length, 60) : end);
  const fields: Record<string, string> = {};
  for (let i = 0; i < block.length; i += 1) {
    const match = /^([A-Za-z_-]+):\s*(.*)$/.exec(block[i]);
    if (!match) continue;
    let value = match[2].trim();
    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const parts: string[] = [];
      while (i + 1 < block.length && /^\s+\S/.test(block[i + 1])) parts.push(block[++i].trim());
      value = parts.join(value.startsWith('>') ? ' ' : '\n');
    }
    fields[match[1].toLowerCase()] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  return { name: fields.name ?? null, description: fields.description ?? null };
}

function checkName(name: string | null, fallback: string | null): string {
  const candidate = (name ?? fallback ?? '').trim().toLowerCase();
  if (!candidate || candidate.length > 64 || !NAME.test(candidate)) {
    throw new HttpError(400, `Skill names use lowercase letters, numbers and single hyphens, up to 64 characters ("${(name ?? fallback ?? '').slice(0, 70)}" doesn't).`, 'invalid');
  }
  if (candidate === 'synced' || candidate === 'goal' || candidate.startsWith('anthropic-skills')) throw new HttpError(400, `"${candidate}" is a reserved skill name.`, 'invalid');
  return candidate;
}

function checkSkillMarkdown(markdown: string): { name: string | null; description: string } {
  if (markdown.length > MAX_SKILL_MD) throw new HttpError(400, 'SKILL.md is over 100,000 characters.', 'too_large');
  const front = readFrontmatter(markdown);
  if (!front.description) throw new HttpError(400, 'SKILL.md needs a description in its frontmatter (it says when the skill applies, e.g. "Use when…").', 'invalid');
  return { name: front.name, description: front.description };
}

function walk(dir: string, base = dir): Array<{ rel: string; size: number }> {
  const out: Array<{ rel: string; size: number }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new HttpError(400, `The archive contains a link (${path.relative(base, full)}). Links aren't allowed in skills.`, 'invalid');
    if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue;
    if (stat.isDirectory()) out.push(...walk(full, base));
    else if (stat.isFile()) out.push({ rel: path.relative(base, full), size: stat.size });
    else throw new HttpError(400, `The archive contains something that isn't a file (${path.relative(base, full)}).`, 'invalid');
  }
  return out;
}

function info(name: string): SkillInfo | null {
  const dir = path.join(skillsDir(), name);
  const file = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const files = walk(dir);
  const front = readFrontmatter(fs.readFileSync(file, 'utf8'));
  return {
    name,
    description: (front.description ?? '').slice(0, 600),
    files: files.length,
    bytes: files.reduce((sum, item) => sum + item.size, 0),
    updatedAt: fs.statSync(file).mtime.toISOString(),
  };
}

export function listSkills(): SkillInfo[] {
  if (!fs.existsSync(skillsDir())) return [];
  return fs.readdirSync(skillsDir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
    .map((entry) => info(entry.name))
    .filter((item): item is SkillInfo => Boolean(item))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Moves a checked folder into place, replacing an older copy only when asked */
function place(source: string, name: string, replace: boolean): SkillInfo {
  ensurePlugin();
  const target = path.join(skillsDir(), name);
  if (fs.existsSync(target) && !replace) throw new HttpError(409, `A skill called "${name}" is already installed. Replace it?`, 'exists');
  const staging = path.join(skillsDir(), `.incoming-${crypto.randomBytes(6).toString('hex')}`);
  fs.cpSync(source, staging, { recursive: true, filter: (item) => !/(^|\/)(__MACOSX|\.DS_Store)(\/|$)/.test(item) });
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(staging, target);
  return info(name)!;
}

export function installSkillFromMarkdown(markdown: string, replace: boolean): SkillInfo {
  const text = markdown.replace(/\r\n/g, '\n').trim();
  const front = checkSkillMarkdown(text);
  const name = checkName(front.name, null);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-'));
  try {
    fs.writeFileSync(path.join(temp, 'SKILL.md'), `${text}\n`, { mode: 0o600 });
    return place(temp, name, replace);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export async function installSkillFromZip(base64: string, replace: boolean): Promise<SkillInfo> {
  const archive = Buffer.from(base64, 'base64');
  if (archive.length === 0) throw new HttpError(400, 'The file is empty.', 'invalid');
  if (archive.length > 50 * 1024 * 1024) throw new HttpError(400, 'Skill archives can be up to 50 MB.', 'too_large');
  if (archive.subarray(0, 2).toString('latin1') !== 'PK') throw new HttpError(400, 'That file is not a .zip archive.', 'invalid');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-'));
  try {
    const zip = path.join(temp, 'skill.zip');
    fs.writeFileSync(zip, archive, { mode: 0o600 });
    const listing = await run('unzip', ['-Z1', zip], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).catch(() => {
      throw new HttpError(400, 'The archive could not be read.', 'invalid');
    });
    const entries = listing.stdout.split('\n').filter(Boolean);
    if (entries.length > MAX_FILES * 2) throw new HttpError(400, `The archive has ${entries.length} entries; skills can hold up to ${MAX_FILES} files.`, 'too_large');
    for (const entry of entries) {
      if (entry.startsWith('/') || entry.includes('\\') || entry.split('/').includes('..')) throw new HttpError(400, `The archive has an unsafe path (${entry.slice(0, 80)}).`, 'invalid');
    }
    // Check the unpacked size before unpacking anything (the last line of `unzip -l` is the total)
    const sizes = await run('unzip', ['-l', zip], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    const total = Number(/^\s*(\d+)\s+\d+\s+files?\s*$/m.exec(sizes.stdout.trim().split('\n').pop() ?? '')?.[1] ?? NaN);
    if (!Number.isFinite(total) || total > MAX_TOTAL) throw new HttpError(400, 'The skill is over 10 MB unpacked.', 'too_large');
    const out = path.join(temp, 'out');
    fs.mkdirSync(out, { mode: 0o700 });
    await run('unzip', ['-qq', '-o', zip, '-d', out], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }).catch(() => {
      throw new HttpError(400, 'The archive could not be unpacked.', 'invalid');
    });
    const files = walk(out);
    if (files.length > MAX_FILES) throw new HttpError(400, `Skills can hold up to ${MAX_FILES} files (this one has ${files.length}).`, 'too_large');
    const large = files.find((file) => file.size > MAX_FILE);
    if (large) throw new HttpError(400, `${large.rel} is over 1 MB.`, 'too_large');
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL) throw new HttpError(400, 'The skill is over 10 MB unpacked.', 'too_large');

    // SKILL.md at the root, or inside one wrapping folder
    let root = out;
    if (!fs.existsSync(path.join(out, 'SKILL.md'))) {
      const folders = fs.readdirSync(out, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== '__MACOSX');
      if (folders.length === 1 && fs.existsSync(path.join(out, folders[0].name, 'SKILL.md'))) root = path.join(out, folders[0].name);
      else throw new HttpError(400, 'No SKILL.md found at the top of the archive or in its one folder.', 'invalid');
    }
    const front = checkSkillMarkdown(fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8'));
    const name = checkName(front.name, root === out ? null : path.basename(root));
    return place(root, name, replace);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function removeSkill(name: string): void {
  if (!NAME.test(name)) throw new HttpError(400, 'Invalid skill name', 'invalid');
  const target = path.join(skillsDir(), name);
  if (!fs.existsSync(target)) throw new HttpError(404, 'No skill with that name', 'not_found');
  fs.rmSync(target, { recursive: true, force: true });
}

export function readSkill(name: string): { name: string; markdown: string } {
  if (!NAME.test(name)) throw new HttpError(400, 'Invalid skill name', 'invalid');
  const file = path.join(skillsDir(), name, 'SKILL.md');
  if (!fs.existsSync(file)) throw new HttpError(404, 'No skill with that name', 'not_found');
  return { name, markdown: fs.readFileSync(file, 'utf8').slice(0, MAX_SKILL_MD) };
}

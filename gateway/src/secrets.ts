/**
 * Credentials kept by the gateway (GitHub, Vercel, database targets), encrypted at
 * rest with AES-256-GCM under WORKBENCH_SECRET_KEY. Values are write-only through
 * the API: the UI can set or clear them and see whether they exist, never read them.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import { readJsonFile, writeJsonFile } from './util.js';

type Sealed = { iv: string; tag: string; data: string; updatedAt: string };
const file = () => path.join(config.dataDir, 'secrets.json');

function key(): Buffer {
  return Buffer.from(config.secretKey, 'base64');
}

function seal(plain: string, name: string): Sealed {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(name));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'), updatedAt: new Date().toISOString() };
}

function open(sealed: Sealed, name: string): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
}

export function setSecret(name: string, value: string): void {
  const all = readJsonFile<Record<string, Sealed>>(file(), {});
  all[name] = seal(value, name);
  writeJsonFile(file(), all);
}

export function deleteSecret(name: string): void {
  const all = readJsonFile<Record<string, Sealed>>(file(), {});
  delete all[name];
  writeJsonFile(file(), all);
}

export function getSecret(name: string): string | null {
  const all = readJsonFile<Record<string, Sealed>>(file(), {});
  const sealed = all[name];
  if (!sealed) return null;
  try {
    return open(sealed, name);
  } catch {
    throw new Error(`Stored credential "${name}" cannot be decrypted. Was WORKBENCH_SECRET_KEY changed?`);
  }
}

export function secretInfo(name: string): { set: boolean; updatedAt: string | null } {
  const all = readJsonFile<Record<string, Sealed>>(file(), {});
  return { set: Boolean(all[name]), updatedAt: all[name]?.updatedAt ?? null };
}

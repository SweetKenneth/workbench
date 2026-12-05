/** Owner settings kept in data/settings.json (plain values only; secrets live in secrets.ts) */

import path from 'node:path';
import { config } from './config.js';
import { readJsonFile, writeJsonFile } from './util.js';

const settingsFile = () => path.join(config.dataDir, 'settings.json');

export function readSetting(key: string): string | null {
  return readJsonFile<Record<string, string>>(settingsFile(), {})[key] ?? null;
}

export function writeSetting(key: string, value: string | null): void {
  const all = readJsonFile<Record<string, string>>(settingsFile(), {});
  if (value === null) delete all[key];
  else all[key] = value;
  writeJsonFile(settingsFile(), all);
}

/** The owner's time zone, reported by the app, for times written into messages */
export function ownerTimeZone(): string | undefined {
  const zone = readSetting('owner.timezone');
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** "3:00 PM" today, or "Sat 3:00 PM" further out, in the owner's time zone */
export function ownerTime(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const far = date.getTime() - Date.now() > 20 * 3600_000;
  return date.toLocaleString('en-US', { weekday: far ? 'short' : undefined, hour: 'numeric', minute: '2-digit', timeZone: ownerTimeZone() });
}

/**
 * Works out what must be re-pointed when an app moves to a new Supabase project: the old
 * project's address and keys, wherever they are written into the database (scheduled jobs,
 * webhooks, Vault entries, functions, stored file links), become the new project's.
 *
 * Old values come from the FAILSAFE capture when there is one, otherwise from the repository
 * (Lovable writes the project's address and public key into the code). New keys come from the
 * Supabase Management API when an access token is saved, otherwise only the address moves.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getSecret } from './secrets.js';
import { readMeta, projectDir } from './projects.js';
import { oldKeys, readState } from './capture.js';
import type { Rewrite } from './restore.js';

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

export function jwtClaims(token: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function repoFiles(root: string): string[] {
  const picks = ['.env', '.env.local', '.env.production', 'src/integrations/supabase/client.ts', 'src/lib/supabase.ts', 'supabase/config.toml'];
  const out = picks.map((rel) => path.join(root, rel)).filter((file) => fs.existsSync(file));
  const functions = path.join(root, 'supabase', 'functions');
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(full, depth + 1);
      else if (/\.(ts|js|mjs|json)$/.test(entry.name) && fs.statSync(full).size < 512 * 1024) out.push(full);
    }
  };
  walk(functions, 0);
  return out;
}

/** Old project keys written in the repository, by role, when their ref matches the old project. */
export function keysFromRepo(projectId: string, oldRef: string): { anon: string | null; service: string | null } {
  const found = { anon: null as string | null, service: null as string | null };
  for (const file of repoFiles(projectDir(projectId))) {
    for (const token of fs.readFileSync(file, 'utf8').match(JWT) ?? []) {
      const claims = jwtClaims(token);
      if (!claims || claims.ref !== oldRef) continue;
      if (claims.role === 'anon') found.anon ??= token;
      if (claims.role === 'service_role') found.service ??= token;
    }
  }
  return found;
}

const managementApi = () => (process.env.WORKBENCH_SUPABASE_API_URL || 'https://api.supabase.com').replace(/\/+$/, '');

/** The new project's keys, by role, from the Management API (needs the saved access token). */
export async function targetKeys(ref: string): Promise<{ anon: string | null; service: string | null; publishable: string | null; secret: string | null }> {
  const keys = { anon: null as string | null, service: null as string | null, publishable: null as string | null, secret: null as string | null };
  const token = getSecret('supabase.accessToken');
  if (!token) return keys;
  try {
    const res = await fetch(`${managementApi()}/v1/projects/${ref}/api-keys?reveal=true`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return keys;
    for (const item of (await res.json()) as { name?: string; type?: string; api_key?: string }[]) {
      if (!item.api_key) continue;
      if (item.name === 'anon') keys.anon = item.api_key;
      else if (item.name === 'service_role') keys.service = item.api_key;
      else if (item.type === 'publishable') keys.publishable ??= item.api_key;
      else if (item.type === 'secret') keys.secret ??= item.api_key;
    }
  } catch {
    /* without keys only the address is re-pointed */
  }
  return keys;
}

export async function buildRewrites(projectId: string, targetUrl: string, targetRef: string): Promise<{ rewrites: Rewrite[]; notes: string[] }> {
  const notes: string[] = [];
  const targetHost = new URL(targetUrl).host;
  // Every name the old project is known by: the capture or backup, and the repository's config
  const refs = [...new Set([readState(projectId)?.sourceRef, readMeta(projectId).profile?.supabase?.projectRef]
    .filter((ref): ref is string => Boolean(ref && /^[a-z0-9]{6,40}$/.test(ref) && ref !== targetRef)))];
  if (!refs.length) {
    notes.push('The old project could not be identified, so nothing was re-pointed.');
    return { rewrites: [], notes };
  }
  const rewrites: Rewrite[] = refs.map((ref) => ({ from: `${ref}.supabase.co`, to: targetHost, label: 'project address' }));
  const captured = oldKeys(projectId);
  const repo = refs.map((ref) => keysFromRepo(projectId, ref)).reduce((a, b) => ({ anon: a.anon ?? b.anon, service: a.service ?? b.service }), { anon: null, service: null });
  const oldAnon = captured.anonKey ?? repo.anon;
  const oldService = captured.serviceKey ?? repo.service;
  const fresh = await targetKeys(targetRef);
  const newService = fresh.service ?? getSecret(`db.${projectId}.serviceKey`);
  const newAnon = oldAnon?.startsWith('sb_') ? (fresh.publishable ?? fresh.anon) : (fresh.anon ?? fresh.publishable);
  if (oldService && newService) rewrites.push({ from: oldService, to: newService, label: 'service key' });
  else if (oldService) notes.push('The old service key appears in the backup but the new one is unknown: save the new service role key (or a Supabase access token) and restore again to re-point it.');
  if (oldAnon && newAnon) rewrites.push({ from: oldAnon, to: newAnon, label: 'public key' });
  else if (oldAnon) notes.push('The old public (anon) key could not be swapped because the new one is unknown. Save a Supabase access token to fix that.');
  return { rewrites, notes };
}

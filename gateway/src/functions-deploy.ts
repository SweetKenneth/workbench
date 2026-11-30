/**
 * Deploys the repository's edge functions to the new Supabase project through the Management API,
 * the same request the Supabase CLI makes for API deploys: a multipart form with a "metadata" JSON
 * part (name, verify_jwt, entrypoint_path, import_map_path, static_patterns, paths relative to the
 * repository root) and one "file" part per source file. Shared code in supabase/functions/_shared
 * travels with every function. The temporary FAILSAFE capture function is never deployed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getSecret } from './secrets.js';
import { projectDir } from './projects.js';
import { HttpError } from './util.js';
import { targetRef } from './database.js';
import { edgeFunctions } from './backend-map.js';

const managementApi = () => (process.env.WORKBENCH_SUPABASE_API_URL || 'https://api.supabase.com').replace(/\/+$/, '');

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) out.push(...filesUnder(full)); }
    else if (entry.isFile() && fs.statSync(full).size < 10 * 1024 * 1024) out.push(full);
  }
  return out;
}

export function deployableFunctions(projectId: string) {
  return edgeFunctions(projectDir(projectId));
}

export function planDeploy(projectId: string, names: string[]) {
  const ref = targetRef(projectId);
  const known = new Set(deployableFunctions(projectId).map((fn) => fn.name));
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length) throw new HttpError(400, `Not in this repository: ${unknown.join(', ')}`, 'invalid');
  if (!names.length) throw new HttpError(400, 'Pick at least one function.', 'invalid');
  if (!getSecret('supabase.accessToken')) throw new HttpError(412, 'Add your Supabase access token first.', 'no_access_token');
  return {
    summary: [
      `Deploy ${names.length} edge function(s) from this working copy to Supabase project ${ref}: ${names.join(', ')}.`,
      'Each keeps its sign-in setting (verify_jwt) from supabase/config.toml. A function with the same name there is replaced.',
      'Functions read their secrets at run time: copy the secrets first.',
    ],
    phrase: `deploy to ${ref}`,
  };
}

export async function deployFunctions(projectId: string, names: string[], log: (line: string) => void) {
  const ref = targetRef(projectId);
  const token = getSecret('supabase.accessToken');
  if (!token) throw new HttpError(412, 'Add your Supabase access token first.', 'no_access_token');
  const root = projectDir(projectId);
  const all = new Map(deployableFunctions(projectId).map((fn) => [fn.name, fn]));
  const shared = filesUnder(path.join(root, 'supabase', 'functions', '_shared'));
  const topLevel = ['deno.json', 'deno.jsonc', 'import_map.json'].map((name) => path.join(root, 'supabase', 'functions', name)).filter((file) => fs.existsSync(file));
  const results: { name: string; ok: boolean; detail: string }[] = [];
  for (const name of names) {
    const fn = all.get(name)!;
    const dir = path.join(root, 'supabase', 'functions', name);
    const own = filesUnder(dir);
    const importMap = ['deno.json', 'deno.jsonc', 'import_map.json'].map((file) => path.join(dir, file)).find((file) => fs.existsSync(file))
      ?? topLevel.find((file) => !file.endsWith('deno.jsonc'));
    const rel = (file: string) => path.relative(root, file).split(path.sep).join('/');
    const form = new FormData();
    form.append('metadata', JSON.stringify({
      name,
      verify_jwt: fn.verifyJwt,
      entrypoint_path: rel(path.join(root, fn.file)),
      import_map_path: importMap ? rel(importMap) : '',
      static_patterns: [],
    }));
    for (const file of [...new Set([...own, ...shared, ...topLevel])]) form.append('file', new Blob([fs.readFileSync(file)]), rel(file));
    log(`Deploying ${name} (${own.length + shared.length} file(s))…`);
    const res = await fetch(`${managementApi()}/v1/projects/${ref}/functions/deploy?slug=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(300_000),
    });
    const text = await res.text();
    if (res.ok) { results.push({ name, ok: true, detail: 'deployed' }); log(`${name}: deployed.`); }
    else { results.push({ name, ok: false, detail: `${res.status}: ${text.slice(0, 300)}` }); log(`${name}: failed (${res.status}) ${text.slice(0, 300)}`); }
  }
  const failed = results.filter((item) => !item.ok);
  if (failed.length) throw new Error(`${failed.length} of ${names.length} function(s) did not deploy: ${failed.map((item) => item.name).join(', ')}`);
  return { deployed: names.length };
}

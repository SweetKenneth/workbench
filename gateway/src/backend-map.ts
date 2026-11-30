/**
 * The backend map: a failsafe/ folder written into the project so the owner and the coding agents
 * can see the whole backend in one place: how to call every table, database function and edge
 * function, which secrets each function reads, what storage holds, which schemas and extensions
 * the app uses, and the move report with what is left to do by hand.
 *
 * It never contains a secret value: secrets appear by name only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { projectDir } from './projects.js';
import { run } from './util.js';
import type { CaptureState, StoredObject } from './capture.js';
import { CAPTURE_FUNCTION_NAME } from './capture-function.js';

interface Swagger {
  paths?: Record<string, Record<string, { parameters?: { name?: string; in?: string; schema?: { properties?: Record<string, { type?: string; format?: string }>; required?: string[] } }[] }>>;
  definitions?: Record<string, { properties?: Record<string, { type?: string; format?: string; description?: string }>; required?: string[] }>;
}

export interface EdgeFunction { name: string; verifyJwt: boolean; secrets: string[]; usesLovableAi: boolean; file: string }

export function edgeFunctions(root: string): EdgeFunction[] {
  const dir = path.join(root, 'supabase', 'functions');
  if (!fs.existsSync(dir)) return [];
  const toml = fs.existsSync(path.join(root, 'supabase', 'config.toml')) ? fs.readFileSync(path.join(root, 'supabase', 'config.toml'), 'utf8') : '';
  const out: EdgeFunction[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name === CAPTURE_FUNCTION_NAME) continue;
    const index = ['index.ts', 'index.js', 'index.tsx', 'index.mjs'].map((name) => path.join(dir, entry.name, name)).find((file) => fs.existsSync(file));
    if (!index) continue;
    const code = fs.readFileSync(index, 'utf8');
    const section = new RegExp(`\\[functions\\.${entry.name.replace(/[-]/g, '\\-')}\\]([^\\[]*)`).exec(toml)?.[1] ?? '';
    out.push({
      name: entry.name,
      verifyJwt: !/verify_jwt\s*=\s*false/.test(section),
      secrets: [...new Set([...code.matchAll(/Deno\.env\.get\(\s*['"`]([A-Za-z0-9_]+)['"`]\s*\)/g)].map((match) => match[1]))].sort(),
      usesLovableAi: /ai\.gateway\.lovable\.dev|LOVABLE_API_KEY/.test(code),
      file: path.relative(root, index),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function apiDoc(openapi: Swagger, supabaseUrl: string): string {
  const lines: string[] = [];
  const defs = openapi.definitions ?? {};
  const paths = Object.keys(openapi.paths ?? {}).sort();
  const tables = paths.filter((p) => p !== '/' && !p.startsWith('/rpc/'));
  const rpcs = paths.filter((p) => p.startsWith('/rpc/'));
  lines.push('# How to call the API', '', `Base URL: \`${supabaseUrl}/rest/v1\`. Every call sends \`apikey: <public key>\` and \`Authorization: Bearer <user's access token or the public key>\`. Row level security decides what each user can see.`, '');
  lines.push(`## Tables and views (${tables.length})`, '');
  for (const p of tables) {
    const name = p.slice(1);
    const def = defs[name];
    const methods = Object.keys(openapi.paths?.[p] ?? {}).filter((m) => ['get', 'post', 'patch', 'delete'].includes(m));
    lines.push(`### ${name}`, '', `Calls: ${methods.map((m) => m.toUpperCase()).join(', ') || 'none'}. In code: \`supabase.from('${name}').select('*')\`, \`.insert({...})\`, \`.update({...}).eq('id', id)\`, \`.delete().eq('id', id)\`.`, '');
    const props = Object.entries(def?.properties ?? {});
    if (props.length) {
      lines.push('| Column | Type | Required | Notes |', '| --- | --- | --- | --- |');
      for (const [column, info] of props) {
        const notes = (info.description ?? '').replace(/\n/g, ' ').replace(/\|/g, '\\|');
        lines.push(`| ${column} | ${info.format ?? info.type ?? ''} | ${def?.required?.includes(column) ? 'yes' : ''} | ${notes} |`);
      }
      lines.push('');
    }
  }
  lines.push(`## Database functions (${rpcs.length})`, '');
  for (const p of rpcs) {
    const name = p.slice(5);
    const body = (openapi.paths?.[p]?.post?.parameters ?? []).find((param) => param.in === 'body');
    const args = Object.entries(body?.schema?.properties ?? {});
    const argText = args.map(([arg, info]) => `${arg}${body?.schema?.required?.includes(arg) ? '' : '?'}: ${info.format ?? info.type ?? 'any'}`).join(', ');
    lines.push(`- **${name}**(${argText}). In code: \`supabase.rpc('${name}', { ${args.map(([arg]) => `${arg}: …`).join(', ')} })\`. REST: \`POST /rest/v1/rpc/${name}\` with a JSON body.`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeBackendMap(projectId: string, input: { state: CaptureState; openapi: Record<string, unknown>; objects: StoredObject[]; log: (line: string) => void }): Promise<string | null> {
  const root = projectDir(projectId);
  const out = path.join(root, 'failsafe');
  fs.mkdirSync(out, { recursive: true });
  const read = input.state.read!;
  const supabaseUrl = input.state.sourceRef ? `https://${input.state.sourceRef}.supabase.co` : '<project URL>';
  const functions = edgeFunctions(root);
  const secretUsers = new Map<string, string[]>();
  for (const fn of functions) for (const name of fn.secrets) secretUsers.set(name, [...(secretUsers.get(name) ?? []), fn.name]);

  fs.writeFileSync(path.join(out, 'openapi.json'), JSON.stringify(input.openapi, null, 2));
  fs.writeFileSync(path.join(out, 'api.md'), apiDoc(input.openapi as Swagger, supabaseUrl));

  // Schema of every app schema, from the full copy when there is one
  let schemaNote = 'No full database copy yet, so no schema.sql.';
  if (read.database) {
    const sources = path.join(config.dataDir, 'db-sources', projectId, read.database.sourceId);
    const dump = fs.readdirSync(sources).map((name) => path.join(sources, name)).find((file) => file.endsWith('.backup'));
    if (dump) {
      const listed = await run('pg_restore', ['--list', dump], { timeoutMs: 600_000 });
      const { planRestore, parseToc } = await import('./restore.js');
      const schemas = planRestore(parseToc(listed.stdout)).userSchemas;
      const result = await run('pg_restore', ['-s', '--no-owner', '--no-privileges', ...schemas.flatMap((schema) => ['-n', schema]), '-f', path.join(out, 'schema.sql'), dump], { timeoutMs: 600_000 });
      schemaNote = result.code === 0 ? `schema.sql: every table, view, function, trigger and policy in ${schemas.join(', ')}.` : 'schema.sql could not be written.';
    }
  }

  const fnLines = functions.map((fn) => `- **${fn.name}** (\`${fn.file}\`): ${fn.verifyJwt ? 'needs a signed-in user' : 'open (verify_jwt = false)'}. Reads: ${fn.secrets.join(', ') || 'no secrets'}.${fn.usesLovableAi ? ' Uses Lovable\'s AI gateway.' : ''} Call: \`supabase.functions.invoke('${fn.name}', { body })\` or \`POST ${supabaseUrl}/functions/v1/${fn.name}\`.`);
  const byBucket = new Map<string, StoredObject[]>();
  for (const item of input.objects) byBucket.set(item.bucket, [...(byBucket.get(item.bucket) ?? []), item]);
  const bucketLines = read.buckets.map((bucket) => {
    const items = byBucket.get(bucket.id) ?? [];
    const folders = [...new Set(items.map((item) => item.path.split('/')[0]).filter((first, _, all) => all.length > 1))].slice(0, 6);
    return `- **${bucket.id}** (${bucket.public ? 'public' : 'private'}${bucket.file_size_limit ? `, max ${bucket.file_size_limit} bytes` : ''}${bucket.allowed_mime_types?.length ? `, types ${bucket.allowed_mime_types.join(' ')}` : ''}): ${items.length} file(s), ${(items.reduce((sum, item) => sum + item.size, 0) / 1048576).toFixed(1)} MB${folders.length ? `; top folders ${folders.join(', ')}` : ''}. Call: \`supabase.storage.from('${bucket.id}').upload(path, file)\`, \`.download(path)\`, ${bucket.public ? `\`.getPublicUrl(path)\`` : `\`.createSignedUrl(path, seconds)\``}.`;
  });
  const secretLines = read.secretNames.map((name) => `- ${name}${secretUsers.has(name) ? `: used by ${secretUsers.get(name)!.join(', ')}` : ': not read by any function in this repository'}${/^LOVABLE_/.test(name) ? '. Lovable-only: will not work outside Lovable.' : ''}`);

  fs.writeFileSync(path.join(out, 'README.md'), [
    '# Backend map (FAILSAFE)',
    '',
    `Written by FAILSAFE capture on ${read.at.slice(0, 10)} from Supabase project \`${input.state.sourceRef ?? 'unknown'}\`. Read this before changing anything that touches the database, storage, secrets or edge functions. No secret values are stored here, only names.`,
    '',
    '- `api.md`: how to call every table, view and database function, with columns and types.',
    '- `openapi.json`: the same, machine-readable (PostgREST OpenAPI).',
    `- \`schema.sql\`: ${schemaNote}`,
    '- `MIGRATION.md`: what moved and what is left to do by hand.',
    '',
    `## Schemas and extensions`, '',
    `App schemas: ${read.database ? '(see schema.sql)' : 'unknown'}. Extensions: ${read.extensions.join(', ') || 'unknown'}.`,
    '',
    `## Edge functions (${functions.length})`, '', ...(fnLines.length ? fnLines : ['None in this repository.']), '',
    `## Storage (${read.buckets.length} buckets, ${read.objects} files)`, '', ...(bucketLines.length ? bucketLines : ['No buckets.']), '',
    `## Secrets (${read.secretNames.length}, names only)`, '', ...secretLines, '',
    `## Scheduled jobs (${read.cron.length})`, '', ...(read.cron.length ? read.cron.map((job) => `- ${job.jobname}: \`${job.schedule}\``) : ['None.']), '',
    `## Vault (${read.vault?.count ?? 0})`, '', ...(read.vault?.names.length ? read.vault.names.map((name) => `- ${name}`) : ['None.']), '',
  ].join('\n'));

  const lovableAi = functions.filter((fn) => fn.usesLovableAi).map((fn) => fn.name);
  fs.writeFileSync(path.join(out, 'MIGRATION.md'), [
    '# Moving this app to your own Supabase project',
    '',
    '## Captured',
    '',
    `- Database: ${read.database ? `complete copy, ${(read.database.bytes / 1073741824).toFixed(2)} GB${read.database.excluded.length ? ` (Supabase internals it may not read: ${read.database.excluded.join(', ')})` : ''}` : `not copied (${read.databaseError ?? 'no database address'}); use Lovable's export instead`}.`,
    `- Secrets: ${read.secretNames.length}. Vault: ${read.vault?.count ?? 0}. Scheduled jobs: ${read.cron.length}.`,
    `- Storage: ${read.buckets.length} bucket(s), ${read.objects} file(s), ${(read.bytes / 1073741824).toFixed(2)} GB.`,
    `- API: ${read.apiPaths} REST paths. Edge functions in the repository: ${functions.length}.`,
    '',
    '## In Workbench, in this order',
    '',
    '1. Database → Restore the FAILSAFE full copy into the new project (logins, every app schema, triggers, storage rules, realtime, jobs, Vault; old addresses and keys re-pointed).',
    '2. Copy storage, then Verify.',
    '3. Copy secrets (untick the Lovable-only ones).',
    '4. Deploy edge functions.',
    '5. Point the app at the new project on a working branch: in Build mode, "Use the new Supabase project: read the URL and public key from VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY everywhere, replacing the hard-coded values." Set those in Vercel too.',
    '',
    '## By hand in the new Supabase project (these live in settings, not in the database)',
    '',
    '- Authentication → URL Configuration: Site URL and every redirect URL the app uses.',
    '- Authentication → Sign In / Providers: turn on each provider the app uses (Google, Apple, …) with your own client ID and secret. Lovable-managed Google sign-in does not move; you need your own Google OAuth client.',
    '- Authentication → Emails: templates and SMTP (custom sender) if the app had them.',
    '- Database → Extensions: anything the restore reported it could not switch on.',
    ...(lovableAi.length ? ['', `## Lovable AI gateway`, '', `These functions call Lovable's AI gateway, which does not work outside Lovable: ${lovableAi.join(', ')}. Replace it with your own provider key (for example OPENAI_API_KEY or ANTHROPIC_API_KEY) and update the code in Build mode.`] : []),
    '',
    `## When everything works`, '', `Ask Lovable to delete the \`${CAPTURE_FUNCTION_NAME}\` function, and press End capture in Workbench (it forgets the captured keys).`,
    '',
  ].join('\n'));

  // Commit on the working branch only
  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })).stdout.trim();
  if (!branch.startsWith(config.workingBranchPrefix)) {
    input.log(`Backend map written to failsafe/ (not committed: ${branch} is not a working branch).`);
    return null;
  }
  await run('git', ['add', '--', 'failsafe'], { cwd: root });
  const commit = await run('git', ['commit', '-q', '-m', 'FAILSAFE: backend map (API, schema, storage, secrets by name, move report)', '--', 'failsafe'], { cwd: root });
  if (commit.code !== 0 && !/nothing to commit/.test(commit.stdout + commit.stderr)) {
    input.log(`Backend map written to failsafe/ but not committed: ${commit.stderr.trim().slice(0, 200)}`);
    return null;
  }
  const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  input.log(`Backend map committed on ${branch} (${sha.slice(0, 7)}).`);
  return sha;
}

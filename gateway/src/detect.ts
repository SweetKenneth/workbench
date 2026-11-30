/**
 * Reads an imported repository and describes it without changing it: framework,
 * package manager, scripts, TypeScript, Supabase backend, Lovable origin.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface ProjectProfile {
  framework: string;
  frameworks: string[];
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'unknown';
  lockfiles: string[];
  scripts: Record<string, string>;
  previewScript: string | null;
  buildScript: string | null;
  typecheckCommand: string | null;
  testScript: string | null;
  lintScript: string | null;
  typescript: boolean;
  hasRootPackageJson: boolean;
  workspaces: boolean;
  supabase: SupabaseProfile | null;
  lovable: boolean;
  vercelJson: boolean;
  nodeVersion: string | null;
  notes: string[];
}

export interface SupabaseProfile {
  projectRef: string | null;
  migrations: string[];
  functions: string[];
  clientEnvNames: string[];
  clientFile: string | null;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));

function listDir(dir: string, filter: (name: string, isDir: boolean) => boolean): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => filter(entry.name, entry.isDirectory()))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function detectSupabase(root: string): SupabaseProfile | null {
  const configToml = path.join(root, 'supabase', 'config.toml');
  const migrationsDir = path.join(root, 'supabase', 'migrations');
  const functionsDir = path.join(root, 'supabase', 'functions');
  const hasDir = exists(root, 'supabase');
  let projectRef: string | null = null;
  if (fs.existsSync(configToml)) {
    const match = /^\s*project_id\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(configToml, 'utf8'));
    projectRef = match ? match[1] : null;
  }
  const clientCandidates = ['src/integrations/supabase/client.ts', 'src/lib/supabase.ts', 'src/lib/supabaseClient.ts', 'lib/supabase.ts'];
  const clientFile = clientCandidates.find((candidate) => exists(root, candidate)) ?? null;
  const envNames = new Set<string>();
  for (const envFile of ['.env', '.env.example', '.env.local.example']) {
    const full = path.join(root, envFile);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
      const match = /^\s*((?:VITE_|NEXT_PUBLIC_)?SUPABASE_[A-Z_]+)\s*=/.exec(line);
      if (match) envNames.add(match[1]);
    }
  }
  if (!hasDir && !clientFile && envNames.size === 0) return null;
  return {
    projectRef,
    migrations: listDir(migrationsDir, (name, isDir) => !isDir && name.endsWith('.sql')),
    functions: listDir(functionsDir, (name, isDir) => isDir && !name.startsWith('_') && !name.startsWith('.')),
    clientEnvNames: [...envNames].sort(),
    clientFile,
  };
}

export function profileProject(root: string): ProjectProfile {
  const notes: string[] = [];
  const pkg = readJson(path.join(root, 'package.json'));
  const scripts = (pkg?.scripts ?? {}) as Record<string, string>;
  const deps = { ...((pkg?.dependencies ?? {}) as Record<string, string>), ...((pkg?.devDependencies ?? {}) as Record<string, string>) };
  const has = (name: string) => typeof deps[name] === 'string';

  const frameworks: string[] = [];
  if (has('next')) frameworks.push('Next.js');
  if (has('@tanstack/react-start') || has('@tanstack/start')) frameworks.push('TanStack Start');
  else if (has('@tanstack/react-router')) frameworks.push('TanStack Router');
  if (has('@remix-run/react') || has('@react-router/dev')) frameworks.push(has('@react-router/dev') ? 'React Router' : 'Remix');
  if (has('astro')) frameworks.push('Astro');
  if (has('nuxt')) frameworks.push('Nuxt');
  if (has('@sveltejs/kit')) frameworks.push('SvelteKit');
  if (has('vite')) frameworks.push('Vite');
  if (has('react')) frameworks.push('React');
  if (has('vue')) frameworks.push('Vue');
  if (has('svelte') && !has('@sveltejs/kit')) frameworks.push('Svelte');
  if (has('express') || has('fastify') || has('hono')) frameworks.push('Node server');
  const framework = frameworks[0] ?? (pkg ? 'Node project' : 'Unknown');

  const lockfiles = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'package-lock.json'].filter((file) => exists(root, file));
  let packageManager: ProjectProfile['packageManager'] = 'unknown';
  const field = typeof pkg?.packageManager === 'string' ? (pkg.packageManager as string).split('@')[0] : '';
  if (field === 'npm' || field === 'pnpm' || field === 'yarn' || field === 'bun') packageManager = field;
  else if (lockfiles.includes('pnpm-lock.yaml')) packageManager = 'pnpm';
  else if (lockfiles.includes('yarn.lock')) packageManager = 'yarn';
  else if (lockfiles.includes('bun.lockb') || lockfiles.includes('bun.lock')) packageManager = 'bun';
  else if (pkg) packageManager = 'npm';
  if (lockfiles.length > 1) notes.push(`Several lockfiles (${lockfiles.join(', ')}). The engine installs with ${packageManager}.`);

  const previewScript = scripts.dev ? 'dev' : scripts.start && !/\bnext\s+start\b/.test(scripts.start) ? 'start' : scripts.serve ? 'serve' : null;
  const typescript = exists(root, 'tsconfig.json');
  const typecheckCommand = scripts.typecheck ? 'typecheck' : scripts['type-check'] ? 'type-check' : typescript ? 'tsc --noEmit' : null;
  const lovable = exists(root, '.lovable') || /lovable-tagger/.test(JSON.stringify(deps)) || /lovable/i.test(String(pkg?.name ?? ''));
  if (!pkg) notes.push('No package.json at the repository root, so the preview cannot start yet.');
  if (pkg?.workspaces) notes.push('This is a workspace (monorepo) root. The preview runs the root dev script.');
  if (previewScript === null && pkg) notes.push('No dev, start or serve script was found for the preview.');

  const engines = (pkg?.engines ?? {}) as Record<string, string>;
  const nvmrc = exists(root, '.nvmrc') ? fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim() : null;

  return {
    framework,
    frameworks,
    packageManager,
    lockfiles,
    scripts,
    previewScript,
    buildScript: scripts.build ? 'build' : null,
    typecheckCommand,
    testScript: scripts.test && !/no test specified/.test(scripts.test) ? 'test' : null,
    lintScript: scripts.lint ? 'lint' : null,
    typescript,
    hasRootPackageJson: Boolean(pkg),
    workspaces: Boolean(pkg?.workspaces),
    supabase: detectSupabase(root),
    lovable,
    vercelJson: exists(root, 'vercel.json'),
    nodeVersion: engines.node ?? nvmrc,
    notes,
  };
}

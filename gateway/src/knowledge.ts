/**
 * What the agent knows before it reads a line of code, beyond the repository itself:
 *
 * - Workspace instructions: the owner's rules for every project (like Lovable's workspace
 *   instructions), kept in data/instructions.md.
 * - Project instructions: rules for one project, stored by the engine with the project. The
 *   engine also adds the repository's own CLAUDE.md or AGENTS.md (Lovable writes AGENTS.md).
 * - A stack playbook picked from the project's detected stack: the conventions of
 *   Lovable-style React apps, Next.js apps and others, in this workspace's own words.
 *
 * The engine sends this context when an agent session starts or the text changes, not with
 * every message, so it costs little plan usage.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { ProjectProfile } from './detect.js';
import { HttpError } from './util.js';

export const MAX_INSTRUCTIONS = 10_000;
const instructionsFile = () => path.join(config.dataDir, 'instructions.md');

export function workspaceInstructions(): string {
  try {
    return fs.readFileSync(instructionsFile(), 'utf8').slice(0, MAX_INSTRUCTIONS);
  } catch {
    return '';
  }
}

export function saveWorkspaceInstructions(text: string): string {
  const clean = text.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (clean.length > MAX_INSTRUCTIONS) throw new HttpError(400, `Keep workspace instructions under ${MAX_INSTRUCTIONS.toLocaleString()} characters (they are ${clean.length.toLocaleString()}).`, 'too_long');
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  if (clean) fs.writeFileSync(instructionsFile(), `${clean}\n`, { mode: 0o600 });
  else fs.rmSync(instructionsFile(), { force: true });
  return clean;
}

/* ---------------------------------------------------------------- playbooks */

export interface Playbook { id: string; name: string; text: string }

const LOVABLE_STYLE: Playbook = {
  id: 'lovable-react',
  name: 'Lovable-style React app',
  text: `This is a Vite + React + TypeScript app in the layout Lovable uses (Tailwind, shadcn/ui, usually Supabase). It may also be edited in Lovable, which syncs through GitHub, so keep its structure recognisable:
- Pages live in src/pages, components in src/components, hooks in src/hooks, and routes are declared in src/App.tsx. The shadcn/ui primitives in src/components/ui are generated building blocks: compose and extend them, don't rewrite them.
- Styling: Tailwind with the design tokens defined in src/index.css and tailwind.config.ts. Use the semantic tokens (background, foreground, primary, muted, accent, border) and add new colours there as HSL variables instead of hard-coding hex values in components.
- Supabase: src/integrations/supabase/client.ts and src/integrations/supabase/types.ts are generated. Don't edit them by hand; use the typed client. Data loading goes through @tanstack/react-query where the project already uses it.
- Database changes go in a new SQL file in supabase/migrations named with a timestamp. Every new table gets row level security turned on with policies. Say that the migration still needs to be applied; never run it yourself.
- Edge functions are Deno files in supabase/functions/<name>/index.ts: handle OPTIONS and CORS, read secrets with Deno.env.get, and never write secret values into code.
- Anything in .env that starts with VITE_ ships to the browser. Only publishable keys belong there.
- Reuse what is there: the existing toast (sonner or use-toast), lucide-react icons, react-hook-form with zod for forms.
- Keep files focused (split components that grow past about 200 lines), keep layouts working at phone width (390px), and keep labels, alt text and visible focus states.
- Keep the package manager and lockfiles as they are; don't add another lockfile.`,
};

const NEXT_APP: Playbook = {
  id: 'nextjs',
  name: 'Next.js app',
  text: `This is a Next.js app. Follow the router it already uses (app/ or src/app for the App Router, pages/ for the Pages Router).
- With the App Router, components are server components by default. Add "use client" only where state, effects or browser APIs are needed, and keep that boundary as low in the tree as possible.
- Follow the project's existing pattern for data and mutations (server actions, route handlers in app/api, or a client library). Only NEXT_PUBLIC_ variables reach the browser; never pass server secrets to client components.
- Use next/link, next/image and the metadata exports the way the project already does.
- Follow the existing styling system (Tailwind config, CSS modules or a component library) and keep layouts working at phone width.`,
};

const REACT_APP: Playbook = {
  id: 'react',
  name: 'React app',
  text: `This is a React app. Before adding something new, read two or three similar files and follow their structure, naming, styling and data patterns. Keep components focused, keep layouts working at phone width, and keep accessibility basics (labels, alt text, focus states).`,
};

/** The same layout for a project that has its own repository and no tie to Lovable */
const INDEPENDENT_STYLE: Playbook = {
  id: 'lovable-react-own',
  name: 'Vite + React app in the Lovable layout (independent)',
  text: LOVABLE_STYLE.text
    .replace('It may also be edited in Lovable, which syncs through GitHub, so keep its structure recognisable:', 'It has its own repository and is not connected to Lovable, but it keeps Lovable\'s layout so it stays familiar:')
    .replace("src/integrations/supabase/client.ts and src/integrations/supabase/types.ts are generated. Don't edit them by hand; use the typed client.", 'src/integrations/supabase/client.ts reads the address and publishable key from .env; import the client from there. Generate types with the Supabase CLI when the schema changes.')
    .replace('The shadcn/ui primitives in src/components/ui are generated building blocks: compose and extend them, don\'t rewrite them.', 'Shared building blocks live in src/components/ui (shadcn/ui style, with the cn helper in src/lib/utils.ts). Add new ones there in the same style.'),
};

export function playbookFor(profile: ProjectProfile | null, independent = false): Playbook | null {
  if (!profile) return null;
  const has = (name: string) => profile.frameworks.includes(name);
  if (has('Next.js')) return NEXT_APP;
  if (independent && has('Vite') && has('React')) return INDEPENDENT_STYLE;
  if (profile.lovable || (has('Vite') && has('React') && profile.supabase)) return LOVABLE_STYLE;
  if (has('React')) return REACT_APP;
  return null;
}

/** The hidden context the engine adds to the agent's first message (and again when it changes) */
export function agentContext(profile: ProjectProfile | null, independent = false): string {
  const parts: string[] = [];
  const workspace = workspaceInstructions().trim();
  if (workspace) parts.push(`<workspace_instructions>\nThe owner's rules for every project. Project instructions and the repository's own rule files come first where they disagree.\n${workspace}\n</workspace_instructions>`);
  const playbook = playbookFor(profile, independent);
  if (playbook) parts.push(`<stack_playbook name="${playbook.name}">\n${playbook.text}\n</stack_playbook>`);
  return parts.join('\n\n');
}

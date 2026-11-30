#!/usr/bin/env node
// Builds the two messages to paste into Lovable to install the FAILSAFE kit in an app.
// Output: failsafe-kit/INSTALL-1-function.md and failsafe-kit/INSTALL-2-admin-page.md
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, rel), 'utf8');
const fence = (rel) => `\`${rel}\`\n\n\`\`\`${rel.endsWith('.tsx') ? 'tsx' : 'ts'}\n${read(rel).trimEnd()}\n\`\`\``;

export function prompts() {
  return [
    `Install FAILSAFE, part 1 of 2: the backup function.

Create this Supabase edge function exactly as written. Do not change, shorten or reformat the code. Keep the default sign-in check for it (verify_jwt stays on; do not add it to config.toml with verify_jwt = false).

Then add a secret named FAILSAFE_ADMIN_EMAILS and ask me for its value (my email address; several can be separated by commas). Only those signed-in users can make or download backups.

Deploy the function. Do not change anything else in the project.

${fence('supabase/functions/failsafe/index.ts')}
`,
    `Install FAILSAFE, part 2 of 2: the admin page.

Create these two files exactly as written. Do not change, shorten or reformat the code.

Then add a page at /admin/failsafe that renders the default export of src/components/failsafe/FailsafePanel.tsx. If the app already has an admin area, put the page there with the same protection and add "FAILSAFE" to the admin navigation; otherwise make the page require a signed-in user. Do not change anything else in the project.

${fence('src/components/failsafe/failsafeRunner.ts')}

${fence('src/components/failsafe/FailsafePanel.tsx')}
`,
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [one, two] = prompts();
  fs.writeFileSync(path.join(here, 'INSTALL-1-function.md'), one);
  fs.writeFileSync(path.join(here, 'INSTALL-2-admin-page.md'), two);
  console.log(`INSTALL-1-function.md ${one.length} chars, INSTALL-2-admin-page.md ${two.length} chars`);
}

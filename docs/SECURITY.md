# Security

The engine runs coding agents that execute shell commands and edit files. Everything below exists because of that.

## What we protect against

1. Someone on the internet or your local network reaching the engine, a terminal, or a preview.
2. A stolen session cookie, or a malicious page in your browser, driving the API.
3. An agent (or code it wrote, or a dependency it installed) damaging your repositories, leaking credentials, deploying to production, or changing a live database.
4. A mistaken tap on a phone causing an irreversible action.
5. Quiet tampering with the record of what happened.

## Controls

### Network

- Engine, gateway, preview proxy and every dev server listen on loopback by default. Verified: none of them accept connections on the machine's LAN address.
- The gateway refuses to start on any address other than loopback or the Tailscale range (100.64.0.0/10, fd7a:115c:a1e0::/48) unless you override it explicitly.
- The engine URL must be loopback; the gateway refuses anything else.
- Next.js dev servers are started with `--hostname 127.0.0.1`; other dev servers get `HOST=127.0.0.1`. Vite already binds to localhost.

### Authentication

- One owner. The passphrase is stored as a scrypt hash (N=2^15). Sessions are random 256-bit ids in an HttpOnly, SameSite=Strict cookie (Secure over HTTPS); only their SHA-256 is stored.
- 14-day sliding expiry, 60-day absolute limit, sign out everywhere, and a new passphrase signs every device out.
- Failed logins: 5 per address per 15 minutes, 25 per hour overall.
- Every API route, the event stream, every preview request and every preview WebSocket upgrade is authenticated. The main port accepts no WebSocket upgrades at all.
- Writes also need the `X-Workbench: 1` header and, when the browser sends one, a matching Origin. A cross-site page cannot set the header without a CORS preflight the gateway never answers.
- An optional API token for local automation (for example MRPHBL) is stored only as a SHA-256 hash (`WORKBENCH_API_TOKEN_SHA256`).

### The preview

- Each preview is served on its own port, so it is a different origin from the workspace: the app being previewed cannot read the workspace page.
- The session cookie is removed before a request reaches the app, so app code never sees it.
- The workspace frames the preview with a sandbox and sends it messages only to the preview's own origin.
- The workspace's own pages send a strict Content Security Policy, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, plus `Strict-Transport-Security` when served over HTTPS.

### Agents

Three layers, so one failing does not open everything:

1. **Mode.** Plan runs use Claude Code's `plan` permission mode and Codex's `read-only` sandbox. Build runs use Claude Code's `acceptEdits` mode (no more `bypassPermissions`) and Codex's `workspace-write` sandbox (no more `--dangerously-bypass-approvals-and-sandbox`).
2. **Policy** (Claude Code, `engine/claudable/lib/workbench/policy.ts`). Every tool call is checked: no reads or writes outside the project, no edits inside `.git`, and no shell commands that push or rewrite git history, switch branches, publish packages, deploy, change a live database (`supabase db push`, `prisma migrate deploy`, `drizzle-kit push`, direct `psql`), escalate privileges, pipe downloads into a shell, read credential folders (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/.codex` and others), dump the environment, kill other processes, or start dev servers. The refusal reason goes back to the agent so it can adjust.
3. **Proof.** After a plan run, the working tree is fingerprinted and compared with the fingerprint taken before it. Any difference is reported loudly and nothing is committed.

Plus:

- Agents get a minimal environment: no engine secrets (`ENCRYPTION_KEY`, `DATABASE_URL`), no tokens, and no `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`.
- Preview installs and dev servers get the same clean environment.
- Runs are limited by turns (120 build, 40 plan) and time (45 minutes by default), and can be stopped at any time.
- A build started on a protected branch moves to a new working branch first.
- A repository's own `.claude/settings.json` can't widen this: agent runs carry managed settings that ignore permission rules from any other settings file, block all hooks and allow no MCP servers. Its CLAUDE.md and AGENTS.md still load as instructions.
- Installed skills live in one folder outside every project. Agents may read it (a skill can point at its own reference files) and can never write it. Uploaded skill archives are refused if they contain links, absolute paths or `..`, more than 200 files, a file over 1 MB or more than 10 MB in all; the unpacked size is checked before anything is unpacked.

Honest limit: the Claude Code policy is pattern based. A determined agent could still find a command it does not recognise. That is why the machine or user isolation in docs/SETUP.md matters, and why nothing an agent does leaves the machine without your approval (see below).

### Git and GitHub

- Credentials reach git through `GIT_ASKPASS` from the environment of a single command: never in a URL, an argument, or `.git/config`.
- Pushes are plain pushes, never forced. There is no force option anywhere in the gateway, and the engine's own force-push fallback was removed. If GitHub has commits the workspace does not, the push is refused and nothing is overwritten.
- Every push needs your approval: a server-issued phrase bound to the project, the target and the exact commit, single use.
- Send (the default) pushes to the project's base branch, usually `main`, so work made here and in Lovable stays in one place. It first brings in GitHub's newer commits, and refuses to send any file that still has conflict marks. Nothing reaches GitHub automatically: the only automatic step is pulling GitHub's changes in when the workspace has nothing of its own to lose.
- In pull request mode, only the `wb/` working branch is pushed; protected branches (`main`, `master`, `production`, `prod`, `release`, `live`, `gh-pages`, and anything GitHub reports as protected) are refused, and merging happens on GitHub.
- Agents themselves still cannot run git commands that change history, branches or remotes. When they combine a conflict they only edit files; the workspace finishes the merge.
- Codex normally runs in its own sandbox. Where the OS blocks that sandbox (Ubuntu 24.04 without the installer's AppArmor rule), Codex runs with the same boundary as the rest of the workspace: its own Linux user, a read-only system, other users' files and server folders hidden. Plan runs stay read-only by instruction and any file a plan run changes is reported.
- Music uploads are checked by content (not by name), capped at 30 MB each and 800 MB in all, stored outside the repository with owner-only file permissions, and streamed only to a signed-in session.
- Agents never commit on the base branch itself: a build started there moves to a new working branch first.

### Updates from the app

The app can only ask for an update. It drops an empty signal file that a root-owned systemd path unit watches; the root job deletes it unread, pulls the Command Handler source in `/root/wbsrc` (refusing if that copy has local edits) and runs the installer, exactly what the console steps do. Progress goes to `/var/lib/workbench-update`, which the app can read and only root can write, so a compromised app can't plant files there for root to follow. Asking needs the owner session and the typed phrase "update", and is refused while an agent is working. Whoever controls the GitHub repository's main branch controls what gets installed, the same as before this button existed.

### Removing projects

Removing a project deletes its copy on the server, chats, runs and images, never the GitHub repository. The confirmation phrase is "remove", "remove anyway" when unsent or unsaved work would be lost, and "delete forever" for a project that only exists in Command Handler. Saved database copies (FAILSAFE captures and dumps) are moved to `data/gateway/removed/` rather than deleted.

### Approvals

High-risk actions need a typed confirmation: pushing, deploying a preview, deploying to production, applying migrations, restoring a database. The gateway issues a plain summary and a phrase (for example `restore into abcd1234`, naming the target project), freezes the exact parameters, and accepts the phrase once, within ten minutes. A changed parameter, a reused approval or a wrong phrase is refused and audited.

### Databases

- Agents cannot apply database changes; they write migration files.
- Restores refuse the source project as a target, run in single transactions that roll back on the first error, and need an approval naming the target.
- FAILSAFE recovery sets are checked file by file against MANIFEST.json before anything runs; FAILSAFE's own `restore.mjs` checks them again.
- Database credentials are passed to `psql` and `pg_restore` through `PG*` environment variables, not arguments.

### Secrets at rest

- GitHub, Vercel and database credentials are encrypted with AES-256-GCM under `WORKBENCH_SECRET_KEY`, which lives only in `workbench.env` (mode 600) and is kept out of the engine's environment.
- The API can set or clear them and say whether they exist. It never returns them. Tested: the database panel's response never contains the saved key.
- Claudable's own token table (plain text) is not used: the gateway does not expose those routes.

### The engine's other routes

The gateway calls named engine routes only. The upstream routes that are unsafe for existing repositories are unreachable from the UI and the API: GitHub connect and push (pushed to the default branch with a force fallback), Vercel deploy (hardcoded to production), project delete, and the plaintext token store.

### Audit

Every sign-in, run, stop, approval, push, deploy, restore, file save and settings change is appended to `data/gateway/audit.jsonl`. Each entry includes the SHA-256 of the previous one; editing or removing a line breaks the chain, and Settings > Security shows where. Values named like secrets are redacted before writing.

## Residual risks you should know about

- Agents run as the engine's operating-system user. Use a dedicated machine or user.
- Codex's `workspace-write` sandbox depends on the operating system (Seatbelt on macOS, Landlock on Linux). If it is unavailable, Codex runs fail; `WORKBENCH_CODEX_SANDBOX=danger-full-access` exists as an explicit, documented escape hatch, not a default.
- Build runs allow network access so package installs work, so an agent could send project files somewhere. The environment holds no secrets to send, but project code could be read.
- The workspace trusts your own repositories' scripts (`npm install` and the dev script run them).

## FAILSAFE capture

- The capture function is generated per session. It holds only the SHA-256 of a 32-byte one-time password and the session's RSA public key; the private key and password stay encrypted on the server. Wrong password or an expired session: 404.
- Every answer, including secret values and the old project's database address and keys, is sealed for this Workbench (RSA-OAEP-256 wrapping a fresh AES-256-GCM key per answer). An intercepted answer is unreadable.
- The function only reads. It never writes, deletes or changes anything in the app. The old project's keys are used only to re-point the restore and are never written to disk unencrypted, logged or shown.
- Captured secret values never reach the browser or the repository: the UI and `failsafe/` show names only. Copying them out is an approved job; ending the capture deletes them.
- Download links (signed storage URLs, backup links) are fetched only from public https addresses; private, tailnet and loopback addresses are refused, also after redirects, and the signed part of a link is never logged.
- Remove the function from the app when the move is done (the panel gives the instruction). Until then, the old project's credentials exist in two places: Lovable and this server's encrypted store.

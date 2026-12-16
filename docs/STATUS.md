# Feature status

Checked on 1 December 2026 against Claudable v3.2.1 (commit `321469f`), Claude Code 2.1.332 with Agent SDK 0.3.332, Codex CLI 0.172.0, Node 22 and PostgreSQL 16.

Four labels, used strictly:

- **Connected and tested**: exercised end to end here by an automated test, with the real component wherever one is named. Where a stand-in was used, the row says which.
- **Implemented, awaiting credentials**: the code is written against the vendor's documented interface, but it needs your account, token or machine to run, so it has not been run.
- **Requires backend implementation**: not built yet.
- **Planned only**: designed, not built.

What "tested" used as stand-ins, everywhere below: the **model** was a scripted local endpoint (`scripts/test/fake-model.mjs`) so the real Claude Code CLI could run without your subscription, and **GitHub** was a local bare git repository reached through `WORKBENCH_GIT_HOST`. Everything else in those tests was real: the gateway, the patched engine, the Claude Agent SDK and CLI, git, npm, the Vite dev server, PostgreSQL and the UI build.

## Priority 1: the working vertical slice

| Feature | Status | Evidence |
| --- | --- | --- |
| Private workspace: owner passphrase, sessions, sign-out everywhere | Connected and tested | `e2e.mjs`: 401 without a session, wrong passphrase refused, login works |
| Every request authenticated, including the event stream, preview pages and preview WebSockets | Connected and tested | `e2e.mjs` and manual curl: API, SSE and preview all answer 401 without the session |
| CSRF protection (X-Workbench header and Origin check on writes) | Connected and tested | curl: write without the header and cross-origin write both refused |
| Engine builds on a 4 GB server: low-memory mode (no type check or lint inside the build, webpack memory optimizations, one CPU) on machines under 12 GB | Connected and tested: peak memory measured at about 1.8 to 2.0 GB, down from 3.1 GB; every suite passed on the low-memory build |
| Real backend connection with patch-level check | Connected and tested | gateway refuses to drive an engine without `workbench-7` |
| Import an existing repository with history, working branch, framework and package manager detection | Connected and tested (local bare repo as GitHub) | `e2e.mjs`: Vite, npm and Supabase detected; history kept; `wb/...` branch created |
| Imported repo never scaffolded, restructured or given files; `.gitignore` untouched; tracked `dist/` stays tracked | Connected and tested | `check-workbench.cjs`, `e2e.mjs` |
| Chat to code with Claude Code (build mode) | Connected and tested (scripted model) | real CLI edits two files, checkpoint commit lands on the working branch |
| Live preview through the authenticated proxy, dev server on loopback, bridge script injected | Connected and tested | Vite app served on proxy port 8790 with the session, 401 without |
| Nothing listens on the network by default | Connected and tested | engine 3000, gateway 8787, preview proxy 8790 and the Vite dev server all refused connections on the machine's LAN address |
| Reviewable checkpoints, diff against base, non-destructive restore | Connected and tested | `e2e.mjs` |
| Stop a running agent | Connected and tested | `e2e.mjs` |
| iPhone layout: four views, keyboard-safe composer, no horizontal overflow, landscape | Connected and tested in Chromium's iPhone emulation (430x932 and 932x430) | screenshots in the delivery; not yet tried on a physical iPhone |

## Priority 2: the complete workflow

| Feature | Status | Evidence |
| --- | --- | --- |
| Plan mode: read-only, plan card, approve and build | Connected and tested for Claude Code (scripted model) | edit attempt refused by policy, tree fingerprint unchanged, no commit |
| Codex plan and build | Partly tested | arguments, read-only and workspace-write sandboxes and the scrubbed environment verified with Claudable's own fake `codex`; the real Codex 0.172 CLI accepts the arguments. A full Codex run needs your ChatGPT login. |
| Model selector with models detected from the signed-in account | Connected and tested signed out | Claude: SDK `supportedModels()` returned Default, Opus, Fable, Sonnet, Haiku with effort levels, without sending a prompt. Codex: `codex debug models` returned 11 listed models. Signed-in lists come from your accounts. |
| Reasoning effort per model, remembered per project | Connected and tested | effort reaches the CLI (`check-effort.cjs`, `e2e.mjs`) |
| Agent sign-in from the UI (Claude code paste, Codex device code) | Implemented, awaiting credentials | parsing tested against Codex 0.172's real device-auth output; a real sign-in needs your accounts |
| Shell and file policy for agents | Connected and tested | 23 dangerous commands refused, 11 normal ones allowed; push, deploys, live database changes, credential folders and writes outside the project refused |
| Agent environment scrubbed (no engine secrets, no API keys) | Connected and tested | `check-workbench.cjs` |
| Visual element selection | Connected and tested up to the iframe | bridge script injected and served; the select message is handled by the UI; tapping an element on a phone not tried |
| Type check after builds and bounded automatic repair (0 to 2 attempts) | Connected and tested (check ran, passed) | the repair loop path itself is covered by code review only, because the scripted change type-checked cleanly |
| One-click repair from errors and checks | Connected and tested | starts a build run with the errors |
| Push working branch with approval, never force, never protected branches (pull request mode) | Connected and tested (local bare remote) | typed phrase required and single use; non-fast-forward refused with nothing overwritten; `main` refused in this mode |
| Auto model choice: each request gets a model and effort that fit it (Sonnet for small changes and questions, Opus for real building, Fable for planning big changes and getting unstuck when the plan offers it), steps down near plan limits, three styles (Balanced, Save usage, Best quality) | Connected and tested (scripted model records the model each request used) | `unit-auto.mjs` 19 checks; `e2e-agent.mjs`: small change ran on Sonnet 5.5, a plan question on Sonnet low effort, a big change previewed as Opus |
| Usage limits: a run stopped by a plan limit or a refused model is recorded; an Auto run that hadn't changed anything retries once on the next model; Codex takes over when every Claude model is out (optional) | Connected and tested (scripted refusals) | `e2e-agent.mjs`: an Opus limit stopped a build, it retried on Sonnet and finished; a refused Fable was marked not available; Check again cleared it. The real limit messages were matched from the Claude Code docs, not yet seen live |
| Plan usage meter (5-hour, weekly, Opus, Sonnet and per-model windows) and greyed-out models (not on the plan, extra credits, at a limit) | Implemented, awaiting a subscription sign-in: read through the Agent SDK's usage call (marked experimental by Anthropic), which costs no usage. This test machine signs in with a key, so it has no plan windows; the screens were checked with sample numbers |
| Model names: an exact version the account offers runs as itself (Opus 5 is never quietly Opus 5.5); ids older catalogs stored still move to the current model | Connected and tested | `check-models.cjs` |
| Claude Code's own system prompt for agent runs, with the workspace's rules appended | Connected and tested | `e2e-agent.mjs` checks the prompt Claude Code sent |
| A repository's own `.claude/settings.json` can't add permission rules, run hooks or start MCP servers; its CLAUDE.md and AGENTS.md still load | Connected and tested | `e2e-agent.mjs`: a repo that allows `git push` and adds a hook; the push was still refused and the hook never ran |
| What the agent knows up front: your rules for every project, each project's rules (up to 10,000 characters, like Lovable's instructions), the repo's CLAUDE.md or AGENTS.md, and a stack playbook (Lovable-style React, Next.js, React); sent when a session starts or the text changes, not with every message | Connected and tested | `e2e-agent.mjs` |
| Skills: install Lovable's exported skill .zip files or paste a SKILL.md; the agent is offered them by description in every project | Connected and tested | `e2e-agent.mjs`: SKILL.md and .zip installs, replace asks first, archives with links or unsafe paths refused, both skills offered to Claude Code |
| Remove a project from Command Handler; the GitHub repository is never touched; the confirmation phrase grows when work would be lost; saved database copies are kept aside | Connected and tested | `e2e-agent.mjs` |
| Update Command Handler from the app (root job pulls and installs; the app only drops a signal file) with a progress screen through the restart | Connected and tested in parts: the gateway side in `e2e-agent.mjs`, the root job against a stand-in installer in `selfupdate-check.sh` (5 checks). Not yet run end to end on the server; it switches on after one more console update |
| Sync with GitHub (default): Get latest and Send straight to `main`, working alongside Lovable (workflow in [LOVABLE.md](LOVABLE.md)) | Connected and tested (local bare remote, a second clone standing in for Lovable) | `e2e-sync.mjs`, 16 checks: automatic pull when nothing could be lost; Send brings in newer commits first and saves a stray lockfile; lockfile-only conflicts take GitHub's copy; conflicts predicted before anything is touched and nothing changed or sent; the agent combines a conflicted file in a real Claude Code run and the checkpoint finishes the merge; conflict marks never sent; use GitHub's version keeps old work on its branch; branch protection explained; pull request mode unchanged; a build on `main` moves to a working branch; every run first catches up with GitHub (fast-forward when nothing is unsent, combined when nothing overlaps, left for the Ship screen when files overlap, never pushed), so Send is a plain fast-forward. Ship and Home say when it's safe to switch to Lovable. Not yet run against github.com itself |
| Hardening: malformed addresses, cookies and socket upgrades answered with 400/401 instead of stopping the gateway; stray promise rejections logged, not fatal; file open and save confined to the project and kept out of `.git`; a repository's `core.fsmonitor` never runs; a token that can't write to the repository named as such, with the fix | Connected and tested | `e2e-hardening.mjs`, 6 checks; the write refusal in `e2e-sync.mjs` (simulated with a server hook). The read side (fetch refused) has the same wording but no automated test |
| Faster loading and lighter polling: the build writes Brotli and gzip copies of the app (about 1.1 MB of text becomes 0.3 MB) and the gateway sends the smallest one the browser accepts; status checks pause while the app is in the background; the audit chain is checked incrementally (full check every 10 minutes and on the Security screen); the engine is noticed within 3 seconds after an update instead of 30; a nearly full disk is announced before it breaks runs | Connected and tested | `e2e-hardening.mjs` (compressed copies decompress to the exact original); full suite run on this build |
| Push with your GitHub token (GIT_ASKPASS, token never in URLs or config) | Implemented, awaiting credentials | |
| List your GitHub repositories, draft pull requests, branch protection lookup | Implemented, awaiting credentials | |
| Vercel: link project, preview deploy of a pushed branch, production deploy behind its own approval | Implemented, awaiting credentials | written against Vercel REST v9, v10 and v13; not called |

## Priority 3: experience and polish

| Feature | Status |
| --- | --- |
| Resizable panes, collapsible sidebar, sizes remembered | Connected and tested in the browser build |
| Session persistence (last project, view, mode, prompt history) | Connected and tested in the browser build |
| Keyboard shortcuts: Cmd+Enter send, Cmd+B sidebar, Cmd+P code, Cmd+Shift+D changes, Cmd+S save | Implemented; not exercised by a test |
| Code editor with save; owner edits committed separately from agent checkpoints | Connected and tested through the API (`Edit README.md` commit on the working branch); the editor UI itself not exercised by a test |
| Audit log with a tamper-evident hash chain | Connected and tested (107 entries verified in one run) |
| Chat: your messages on the right, the agent's on the left, each reply labelled with the agent and the model the engine actually ran (`modelName`), a Copy button on every turn and on code blocks | Connected and tested in the browser build at iPhone size (393 px) against a live run |
| Chat: the agent's steps folded into one plain sentence ("Read 2 files, changed 1 file and ran 1 command"), with the full list one tap away | Connected and tested against a live run; the engine's temporary "tool starting" messages are replaced by the saved step, so nothing is counted twice |
| Watch it work: live dock in Chat and a card on Home with the mascot's emote, the current step in plain words and the stages reached (read, plan, write, check). Stages come only from steps the engine reported | Connected and tested against a live run |
| Plain-English replies (default) or full detail, chosen in Agents and models; Plan answers plain questions without forcing a plan | Connected and tested: the instructions reach the model on every request, checked through the scripted model's `/__system` log. How well a real model follows them has not been tested |
| Run instructions travel with each message, because Claude Code reuses a resumed session's original system prompt (before this, a Build run in a session that started with Plan was sent Plan instructions; the tool policy still enforced the right mode) | Connected and tested: Plan then Build in one session each received their own instructions |
| No sideways sliding in chat on a phone; long paths, commands and code wrap | Connected and tested (message list width equals the screen width) |
| Keyboard: the app stays inside the part of the screen the iPhone keyboard leaves, and the field you tap scrolls into view | Implemented; checked only in a desktop browser at phone size. Not tested on a physical iPhone |
| Neon glass look from the Command Handler mockups; Agents and models, Connections, This project and Security as their own screens under More | Connected and tested in the browser build at iPhone size and on desktop |
| Image Studio: describe an image, pick a look, get it in seconds, save it into the project as its own commit. Uses Cloudflare Workers AI (FLUX.1 schnell) on Cloudflare's free daily allowance with your own account and token | Implemented, awaiting credentials: tested end to end against a stand-in Cloudflare API (connect, create, daily limit message, unsafe save paths refused, save and Replace, delete; 8 checks). Connecting picks the token out of whatever was pasted (the whole test command, stray spaces or invisible characters, a cfut_ or cfat_ token) and the Account ID out of a dashboard link, and every refusal says what was wrong (Global API Key, an ID instead of the token, too short, unknown token, missing Workers AI permission or wrong account) without echoing the token. Errors stay on the form in readable text. Not yet run against the real Cloudflare API |
| Load safety net: a missing app file is a plain 404 (it used to come back as the page, which Safari silently refused, leaving a white screen after an update), the page is never cached, and if the app hasn't started in 12 seconds a screen says why with a Reload button | Connected and tested: a stale page after an update shows the message, Reload brings the app back |
| Codex can write on Ubuntu 24.04: the engine checks once whether Codex's sandbox (bubblewrap) starts; if not, Codex runs inside the workspace's own isolation. The installer also allows bubblewrap through AppArmor so the real sandbox works | Connected and tested with a stand-in that fails the way Ubuntu 24.04 does, and with the real Codex 0.174 sandbox. Not yet run on the real server |
| Auto stays with Claude: switching to Codex when Claude models are at their limit is now off unless turned on in Agents and models | Connected and tested |
| Music: upload songs from the phone, stored privately on the server (never in the repository), shuffled in the app with play, skip and mute. On iPhone it uses the plain audio element so it plays through the speaker even on silent, starts on the first real tap (a "Tap to play" hint pulses if Safari refused), and volume is the side buttons because Safari ignores page volume. Elsewhere a volume slider works through Web Audio | Connected and tested: `e2e-music.mjs` (5 checks) and playback in Chromium and Playwright WebKit, including the refused-autoplay hint. Not yet played on a real iPhone |
| Rejected Claude sign-in | Connected and tested: `e2e-signin.mjs` (3 checks). A refused or expired sign-in stops the run within seconds with one message and a Sign in button in chat, on Home and in the model picker; status shows Claude as signed out until a run works again. Busy and rate-limit retries show as one notice instead of looking stuck. Not yet seen with a real expired account |
| Git lock files left by an interrupted git (a time limit, a restart during an update) | Connected and tested: `unit-gitlock.mjs` (5 checks) and a Send-after-crash check in `e2e-sync.mjs` (12 checks). Git jobs that change a project take turns; a leftover lock is removed only when no git is running in that project (checked in /proc), otherwise the job waits and then explains in plain words; status checks never take the lock; locks left by a restart are cleared when the gateway starts |
| New project with a repository of its own: the Command Handler starter (Vite, React, TypeScript, Tailwind, Lovable's layout, lockfile included), private by default, optionally with a Supabase backend you already have (address and publishable key checked first; secret keys refused) or a new one made through the Supabase Management API (waits until healthy, keeps the secret key on the server as the database target, says so plainly when the free plan's 2-project limit stops it) | Connected and tested against local stand-ins for GitHub and Supabase: `e2e-independent.mjs` (10 checks), including the new project's live preview through the proxy. Not yet run against real GitHub or the real Supabase Management API |
| Copy and continue: a new repository with the full history plus exactly what the workspace has now (unsent commits, unsaved and new files), or straight from a GitHub repository; the original repository and workspace are never written to; instructions and model choices come along; the copy is marked independent and the agent is told it has no Lovable tie | Connected and tested: `e2e-independent.mjs` (the Lovable stand-in's main, the original's branch, index and unsaved files compared before and after) |
| Use your own Supabase in the code: .env, supabase/config.toml, the Supabase client and any file holding the old address or key (stored media links) switched in one commit; stronger phrase on a repository shared with Lovable; Lovable-only sign-in and AI gateway flagged | Connected and tested: `e2e-independent.mjs` |
| Look: Workstation (default), an old computer reimagined: a warm platinum case, machined panels and keys that press, one signal orange for the next action, amber for plan mode and counts, green for ready and done, red for stop and errors. The machine talks on a green backlit LCD: Home's screen shows an original pixel face whose mood follows the agent (blinks when idle, looks around and talks while working, looks up while planning, grins when done, frowns on errors), a level meter and the time; logs, terminals, diffs, code blocks, the code editor (phosphor syntax colours, amber numbers) and what's playing are green screens too. Project tiles are keycaps in five finishes. The 8 second opening boots a monitor: the backlight flickers on, two lines about the screen and the app (both true when shown), then the face draws itself in and says hi. Each look is its own stylesheet, injected alone; pop art is unchanged under More > Look, music and intro. The dot matrix takeover look was removed | Connected and tested: contrast checked on every phone screen and the desktop (only disabled buttons under 4.5:1), 29 screens opened with no errors or overflow, both looks switched live in WebKit at iPhone size, core (14), sign-in (3) and music (5) suites pass. Not yet seen on a physical iPhone |
| Look: pop art meets a surreal dusk desert (comic panels, ink outlines, halftone dots, melting drips), micro-interactions, and an 8 second KESJr opening screen (tap to skip, can be turned off, still frames with Reduce Motion) | Done: every phone and desktop screen opened with no errors, and screenshots reviewed |
| Design and media tools on the server (ImageMagick, ffmpeg, cwebp, pngquant, optipng, jpegoptim, rsvg-convert, potrace, exiftool, ripgrep), and the agents are told which ones are installed | Connected and tested: the run instructions list only tools found on the machine, checked through the scripted model's log. The installer step has not run on the real server yet |
| Confirmations: a short phrase (`push`, `deploy preview`), capitals and dash styles ignored, a confirm button pinned above the iPhone keyboard, Enter or Go also confirms. Production deploys still need the full project phrase | Connected and tested at iPhone size (push confirmed by button and by Enter) |
| Push rejection explained in plain words; Ship links straight to the new pull request and to Connections when GitHub or Vercel is missing | Connected and tested |
| A screen that crashes shows "Try again" instead of a blank app (fixed the Logs screen crash that caused this) | Connected and tested: all phone screens and desktop tabs opened with no page errors and no failed requests |
| SHPBL governance interface | Planned only: the hook runs before every run; the SHPBL adapter itself is not written and is off by default (see docs/SHPBL.md) |

## Databases (Lovable Cloud to your own Supabase)

| Feature | Status | Evidence |
| --- | --- | --- |
| Detect the Supabase backend in an imported repo (project ref, migrations, edge functions, env names) | Connected and tested | |
| Restore a Lovable-style pg_dump export: auth users with password hashes first, then the public schema with foreign keys and RLS | Connected and tested against PostgreSQL 16 with a Supabase-shaped schema | not yet tried with a real Lovable export file |
| A second restore into a non-empty target fails and rolls back | Connected and tested | |
| FAILSAFE recovery set: checksum verification, tampering detected, restore through FAILSAFE's own `restore.mjs`, row counts verified | Connected and tested (stand-in Data API) | `restore.mjs` generated from shpbl-master's `restore-script.ts` |
| Apply `supabase/migrations` to the target in one transaction | Connected and tested against PostgreSQL 16 | |
| Storage bucket files, edge function deploys and secrets | Requires backend implementation | moved by hand for now |
| FAILSAFE v2 as a drop-in for every Lovable Cloud app (auth users, storage) | Planned only | next session |

| Big backups: "Download to server" from a link, 20 GB limit, disk-space guard, hours-long restores | Connected and tested (local stand-in for the storage host) | `download-link.mjs`: redirects followed, private and tailnet addresses refused (also after a redirect), expired link explained, cut-off transfer refused and cleaned up, signed part of the link never logged; a 3 GB download took 10 s with 122 MB peak memory |

## FAILSAFE capture and the full restore

| Feature | Status | Evidence |
| --- | --- | --- |
| Capture function: generated per session, read-only, sealed answers, one-time password, expiry | Connected and tested (real Deno) | `e2e-failsafe.mjs`: wrong password gets 404; no secret readable in the raw response |
| Read everything: secrets, complete live database copy, Vault unlocked, scheduled jobs, extensions, REST API description, storage inventory | Connected and tested (stand-in storage and REST) | 4 secrets, Lovable-only flagged; full pg_dump via the app's database address; 2 Vault entries; 3 files in 2 buckets |
| Backend map in the repository (`failsafe/`), committed on the working branch, no secret values | Connected and tested | api.md, openapi.json, schema.sql (incl. a non-public schema), README with secrets by name and which function reads each, MIGRATION.md flags Lovable AI use |
| Full restore: every app schema, extensions in place, logins incl. passkeys, sign-up trigger, storage policies, realtime, Vault, rewrite of old address and keys, row counts | Connected and tested (PostgreSQL 16 + pgvector) | brain schema with vectors, HNSW index and similarity function work; trigger fires on a new sign-up; Vault and stored links re-pointed; 7 tables counted |
| Logins across auth versions | Connected and tested | an older export without `identities.provider_id` restores into a newer auth schema; second run skips existing logins |
| Scheduled jobs (pg_cron) | Partly tested | reported clearly when pg_cron is off in the target; the restore into a target with pg_cron on is not tested here (pg_cron would not load on this test server) |
| Storage copy with backup and verify | Connected and tested (stand-in Storage API) | bucket settings kept, files byte-identical incl. names with spaces, rerun uses the backup copy, verify matches |
| Secrets copy (Management API) | Connected and tested (stand-in) | values arrive, Lovable-only key left behind |
| Edge function deploy (Management API) | Connected and tested (stand-in) | request built like the Supabase CLI's API deploy: metadata paths, verify_jwt, shared code; not yet run against the real Supabase API |
| Against a real Lovable Cloud app and real Supabase | Requires your apps | first real run is mrphbl |

## FAILSAFE kit (installed in the app)

| Feature | Status | Evidence |
| --- | --- | --- |
| Backup function: admin-only, schema snapshot, table slices via COPY, logins, storage inventory, encrypted secrets and Vault, manifest with SHA-256, 7-day import link, list, delete | Connected and tested (real Deno and postgres.js against PostgreSQL 16 + pgvector; stand-in Storage and Auth) | `e2e-kit.mjs`: non-admin refused; enum, composite-free schema, vector in public, functions ordered by dependency, sign-up trigger, storage policies captured |
| Admin page runner and Download zip | Connected and tested (the installed runner file, run in Node) | zip passes `unzip -t`, contains every slice and storage file; the panel type-checks in strict mode as a Lovable app would compile it |
| Workbench import (link or zip), SHA-256 verify, restore, passphrase unlock, storage and secrets copy | Connected and tested | 7 tables match, same password hashes, Face ID passkey, identity and sequences continue, view and generated column work, trigger fires, Vault and links re-pointed |
| Inside a real Lovable Cloud app | Requires your app | first install is the real test (the function's database address and the admin check against real Supabase Auth) |

## Server install

| Feature | Status | Evidence |
| --- | --- | --- |
| One-command Ubuntu install (`scripts/server-bootstrap.sh`): own user, own Node.js, both agent CLIs, PostgreSQL 17 client, build, passphrase | Connected and tested | full runs on a clean Ubuntu 24.04 user, including a rerun over an existing install and an install onto a separate disk path (`WB_HOME`); shellcheck clean |
| Always-on service with memory, CPU and disk-priority limits and hidden paths (`/opt`, `/srv`, other disks, other homes) | Partly tested | generated unit passes `systemd-analyze verify`; the service command ran and answered sign-in and status. This sandbox has no systemd, so the limits themselves take effect on the first real server |
| Tailscale install, HTTPS publishing, fallback to the private Tailscale address | Requires your server | needs a real tailnet sign-in |

## Not built in this pass

| Item | Status |
| --- | --- |
| Monorepo previews (an app in a subfolder, pnpm or yarn workspaces) | Requires backend implementation |
| More than ten simultaneous previews | Requires backend implementation (one proxy port each, range is configurable) |
| Separate planning and building agents | Planned only: the run model has a stage assignment slot for it |
| Push notifications to the phone when a run finishes | Planned only |
| Video and music generation | Not built: no free API exists for either today (see the note in docs/SERVER.md) |

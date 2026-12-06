# API

The full machine-readable description is [openapi.yaml](openapi.yaml). This page is the short version.

## Authentication

- Browser: `POST /api/v1/auth/login` with `{"passphrase": "..."}` and the header `X-Workbench: 1`. The response sets the `wb_session` cookie (HttpOnly, SameSite=Strict).
- Local automation: `Authorization: Bearer <token>`, where `WORKBENCH_API_TOKEN_SHA256` in `workbench.env` holds the token's SHA-256. Generate one with `openssl rand -hex 32` and store `printf %s <token> | shasum -a 256`.
- Every non-GET request made with the cookie needs `X-Workbench: 1` and, when the browser sends one, a matching `Origin`.
- Everything else answers 401 without a session or token, including the event stream and preview ports.

## Conventions

- JSON in, JSON out. Errors are `{error, code, details}` with a meaningful status (400 invalid, 401 sign in, 403 approval or protection, 409 busy or conflicting state, 412 missing connection, 503 engine unavailable).
- Long operations (import, push, deploy, database steps) return `{jobId}`. Poll `GET /api/v1/jobs/{job}` or watch `job.*` events on the project's event stream.
- High-risk actions use a two-step approval: `.../approval` returns `{approvalId, summary, phrase, expiresAt}`; the action needs `{approvalId, confirm}` with the phrase typed back, once, within ten minutes, for exactly the parameters that were approved.

## Events

`GET /api/v1/projects/{id}/events` is a server-sent event stream with two event names:

- `engine`: the engine's own events (`message` with chat messages and tool steps, `status` with run progress, checkpoints and plan verification, `preview_error`).
- `gateway`: `run.started`, `run.finished` (with changed files, checkpoint, plan verification and errors), `diagnostics.started`, `diagnostics.finished`, `job.started`, `job.log`, `job.finished`.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/v1/auth/session` | Whether this browser is signed in, and whether an owner passphrase exists |
| POST | `/api/v1/auth/login` | Sign in with the owner passphrase. Body {passphrase}. Sets the session cookie |
| POST | `/api/v1/auth/logout` | Sign out this browser |
| GET | `/api/v1/system/status` | Engine health and patch level, agent sign-in state, CLI versions, connections, limits, audit chain state |
| GET | `/api/v1/agents/models` | Models each signed-in agent offers, detected from the CLIs. Query refresh=1 to re-detect |
| GET | `/api/v1/agents/auth` | Sign-in state of each agent |
| GET | `/api/v1/agents/{agent}/sign-in` | Current sign-in flow for claude or codex |
| POST | `/api/v1/agents/{agent}/sign-in` | Start the official sign-in (Claude subscription login, Codex device code) |
| PATCH | `/api/v1/agents/{agent}/sign-in` | Submit the code the sign-in page showed. Body {code} |
| DELETE | `/api/v1/agents/{agent}/sign-in` | Cancel a sign-in |
| PUT | `/api/v1/settings/connections/github` | Save (verified) or clear the GitHub token. Body {token} or {token: null} |
| PUT | `/api/v1/settings/connections/vercel` | Save (verified) or clear the Vercel token. Body {token, teamId?} or {token: null} |
| PUT | `/api/v1/settings/connections/cloudflare` | Save (verified against Cloudflare) or clear the Workers AI token. Body {accountId, token} or {token: null} |
| GET | `/api/v1/agents/auto[?refresh=1]` | Auto settings, what each Claude model can do right now (listed, extra credits, refused, limited, usage) and plan usage |
| PUT | `/api/v1/settings/auto` | Body {style?: "balanced" \| "save" \| "best", extraCredits?: boolean, codexFallback?: boolean} |
| POST | `/api/v1/agents/models/recheck` | Forget learned limits and refusals, read models and usage again |
| PUT | `/api/v1/settings/timezone` | Body {zone}: the owner's IANA time zone, for times in messages |
| POST | `/api/v1/projects/{id}/auto/preview` | What Auto would pick now. Body {prompt, mode, images?, selection?}. Returns {agent, model, modelName, effort, tier, reason, notes, signals, score} |
| GET, PUT | `/api/v1/settings/instructions` | Your rules for every project. Body {text} (up to 10,000 characters) |
| GET, PUT | `/api/v1/projects/{id}/knowledge` | This project's rules ({instructions}), plus which repo rule file and playbook apply |
| GET, POST | `/api/v1/skills` | List skills; install one. Body {zip: base64} or {markdown}, replace?: boolean. 409 when the name exists and replace isn't set |
| GET, DELETE | `/api/v1/skills/{name}` | Read a SKILL.md; remove a skill |
| GET, POST | `/api/v1/music` | List songs; upload one (raw audio body, X-Filename header with the URI-encoded name; MP3, M4A, WAV or OGG, checked by content, up to 30 MB) |
| GET, DELETE | `/api/v1/music/{track}` | Stream a song (supports Range, 206); remove it |
| POST | `/api/v1/projects/{id}/remove/approval` | Approval to remove a project from Command Handler (phrase: "remove", "remove anyway" when unsent or unsaved work would be lost, "delete forever" for a project that only exists here) |
| POST | `/api/v1/projects/{id}/remove` | Body {approvalId, confirm, keepDatabaseCopies? (default true)}. The GitHub repository is never touched |
| GET | `/api/v1/system/update[?refresh=1]` | Current version, what's new on GitHub, and update progress with the last log lines (tokens scrubbed) |
| POST | `/api/v1/system/update/approval` | Approval to update (phrase "update"); refused while an agent is working or an update runs |
| POST | `/api/v1/system/update` | Body {approvalId, confirm}. Drops the signal file the root update job watches |
| GET | `/api/v1/projects/:id/images` | Image Studio gallery for the project, plus whether Cloudflare is connected |
| POST | `/api/v1/projects/:id/images` | Create an image. Body {prompt (1 to 2048 characters), steps? (1 to 8, default 4)} |
| GET | `/api/v1/projects/:id/images/:image` | The image itself (JPEG) |
| POST | `/api/v1/projects/:id/images/:image/save` | Copy into the project and commit it on the working branch. Body {path (ends in .jpg, inside the project, no .git), overwrite?}. 409 while an agent is running or when the file exists without overwrite |
| DELETE | `/api/v1/projects/:id/images/:image` | Remove from the gallery (a copy already saved into the project stays) |
| GET | `/api/v1/settings/sessions` | Signed-in devices |
| POST | `/api/v1/settings/sessions/revoke-all` | Sign out every device |
| GET | `/api/v1/audit` | Audit entries, newest first, and the hash-chain check. Query projectId, limit |
| GET | `/api/v1/governance` | Governance provider and pipeline (off by default) |
| GET | `/api/v1/github/repos` | Repositories the GitHub token can see. Query q |
| POST | `/api/v1/github/import` | Import a repository as a project. Body {fullName, baseBranch?, agent?}. Returns {jobId}; the job result is the project |
| POST | `/api/v1/github/copy` | Copy a repository into a new one of your own (full history) and open the copy. Body {fullName, name, repoName?, private?}. Returns {jobId} |
| POST | `/api/v1/projects/new` | New project with its own repository, from the starter (Vite, React, TypeScript, Tailwind). Body {name, repoName?, private?, agent?, backend?: {mode: 'none'} or {mode: 'existing', url, key} or {mode: 'create', organization?}}. Returns {jobId}; the job result is the project, with `warnings` |
| POST | `/api/v1/projects/{id}/copy` | Copy and continue: a new repository with the full history and what the workspace has now (unsent and unsaved work included); the original repository and workspace are not changed. Body {name, repoName?, private?}. Returns {jobId} |
| GET | `/api/v1/projects/{id}/backend` | The Supabase address and key the code uses now, whether the project is independent, the phrase to confirm, and Lovable-only services found in the code |
| POST | `/api/v1/projects/{id}/backend` | Switch the code to your own Supabase project and commit it. Body {url, key (publishable or anon), confirm}. 428 without the phrase, 400 for secret keys, 409 with unsaved changes |
| GET | `/api/v1/projects` | All projects with import metadata and settings |
| GET | `/api/v1/projects/{id}` | One project and its active run |
| PATCH | `/api/v1/projects/{id}` | Per-project settings. Body any of {agent, model, effort, autoRepair} |
| POST | `/api/v1/projects/{id}/profile` | Read the repository again (framework, package manager, scripts, Supabase) |
| POST | `/api/v1/projects/{id}/runs` | Start a run. Body {prompt, mode: plan or build, agent?, model?, effort?, images?, selection?}. Model null or "auto": Auto picks the agent, model and effort, and the run carries {auto: {reason, notes, tier}}; a retry on another model carries retryOf |
| GET | `/api/v1/projects/{id}/runs` | Recent runs and the active one |
| POST | `/api/v1/projects/{id}/runs/stop` | Stop the running agent |
| GET | `/api/v1/projects/{id}/messages` | Chat history, chronological. Query limit, offset (from the newest) |
| GET | `/api/v1/projects/{id}/events` | Server-sent events. Event "engine": engine messages and status. Event "gateway": run, job and diagnostics events |
| GET | `/api/v1/projects/{id}/tree` | Directory listing. Query dir |
| GET | `/api/v1/projects/{id}/file` | File content. Query path |
| PUT | `/api/v1/projects/{id}/file` | Save a file and commit it as an owner edit. Body {path, content} |
| GET | `/api/v1/projects/{id}/search` | Search file contents. Query q |
| GET | `/api/v1/projects/{id}/git/diff` | Unified diff and per-file stats. Query against=base, HEAD or a commit |
| GET | `/api/v1/projects/{id}/checkpoints` | Checkpoint history |
| GET | `/api/v1/projects/{id}/checkpoints/{sha}/diff` | Diff of one checkpoint |
| POST | `/api/v1/projects/{id}/checkpoints/restore` | Restore files to a checkpoint as a new commit. Body {sha} |
| POST | `/api/v1/projects/{id}/git/branch` | Start a new working branch from the latest base on GitHub. Body {label?} |
| POST | `/api/v1/projects/{id}/git/fetch` | Check GitHub now (skips the 20 s limit) and return the sync status, fast-forwarding when nothing here could be lost |
| GET | `/api/v1/projects/{id}/git/status?refresh=1` | Branch status plus sync: mode, behind (new on GitHub), ahead (to send), merging, predicted conflicts, lastFetchedAt, autoUpdated. With refresh=1 it checks GitHub (at most every 20 s) and fast-forwards when nothing here could be lost |
| PUT | `/api/v1/projects/{id}/git/mode` | Where Send goes. Body {mode: "base" \| "branch"} |
| POST | `/api/v1/projects/{id}/git/pull` | Get latest: brings in the base branch from GitHub (merge, never rebase). Returns {jobId}; a conflict fails the job with errorCode merge_conflict and errorDetails.files, leaving everything unchanged |
| POST | `/api/v1/projects/{id}/git/combine` | After a conflict: starts the merge and a Build run that combines the marked files. Returns {merged, files, run} |
| POST | `/api/v1/projects/{id}/git/merge/abort` | Cancel an unfinished combine |
| POST | `/api/v1/projects/{id}/git/use-github` | After a conflict: start a fresh working branch from GitHub's base branch; earlier work stays on its old branch. Returns {jobId} |
| POST | `/api/v1/projects/{id}/git/push/approval` | Request approval to Send (to the base branch, or the working branch in pull request mode). Returns {approvalId, summary, phrase, expiresAt} |
| POST | `/api/v1/projects/{id}/git/push` | Send. Body {approvalId, confirm}. Returns {jobId}. Error codes: merge_conflict, conflict_marks, base_protected, push_rejected, push_failed |
| POST | `/api/v1/projects/{id}/git/pull-request` | Open (or find) a draft pull request into the base branch. Body {title, body?} |
| GET | `/api/v1/projects/{id}/preview` | Preview state and the authenticated proxy URL |
| POST | `/api/v1/projects/{id}/preview/start` | Install if needed and start the dev server |
| POST | `/api/v1/projects/{id}/preview/stop` | Stop the dev server |
| GET | `/api/v1/projects/{id}/preview/logs` | Dev server output |
| POST | `/api/v1/projects/{id}/install` | Install dependencies |
| POST | `/api/v1/projects/{id}/diagnostics/typecheck` | Run tsc --noEmit and return structured errors |
| GET | `/api/v1/projects/{id}/vercel` | Vercel link and recent deployments |
| GET | `/api/v1/vercel/projects` | Vercel projects the token can see. Query q |
| POST | `/api/v1/projects/{id}/vercel/link` | Link a Vercel project. Body {projectId} or {create: true, name} |
| POST | `/api/v1/projects/{id}/vercel/deploy/approval` | Request approval to deploy. Body {target: preview or production} |
| POST | `/api/v1/projects/{id}/vercel/deploy` | Deploy. Body {target, approvalId, confirm}. Returns {jobId} |
| GET | `/api/v1/projects/{id}/database` | Detected Supabase backend, target, uploaded backups, available tools |
| PUT | `/api/v1/projects/{id}/database/target` | Save target URL and credentials (write-only). Body {url?, serviceKey?, dbUrl?, clear?} |
| POST | `/api/v1/projects/{id}/database/sources` | Upload a backup as the raw request body (application/octet-stream) with header X-Filename |
| DELETE | `/api/v1/projects/{id}/database/sources/{source}` | Remove an uploaded backup |
| POST | `/api/v1/projects/{id}/database/steps/{step}/approval` | Request approval for apply_migrations, restore_pgdump or restore_failsafe. Body {sourceId?} |
| POST | `/api/v1/projects/{id}/database/steps/{step}` | Run a database step. Body {approvalId, confirm, sourceId?}. Returns {jobId} |
| POST | `/api/v1/projects/{id}/database/verify` | Compare target row counts with a FAILSAFE manifest. Body {sourceId} |
| GET | `/api/v1/jobs/{job}` | Job status, log and result |
| GET | `/api/v1/jobs` | Recent jobs. Query projectId |

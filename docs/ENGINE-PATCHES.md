# Engine patches

Upstream: `https://github.com/anymorph-ai/Claudable` at `321469f` (v3.2.1), recorded in `engine/UPSTREAM`. The thirteen files in `engine/patches/` are `git format-patch` output, applied with `git am` by `scripts/setup.sh`. When an update raises `patch_level` in `engine/UPSTREAM`, setup rebuilds the engine branch from the pinned commit with every patch, so existing installs pick up new patches. New logic lives in new files under `lib/workbench/` and `app/api/workbench/`, so the edits to upstream files stay small.

The gateway checks `GET /api/workbench/health` and refuses to run agents unless the engine reports patch level `workbench-7`.

## What changed and why

| Area | Upstream behaviour | Patched behaviour |
| --- | --- | --- |
| Claude Code permissions | `permissionMode: 'bypassPermissions'` | Plan: `plan`. Build: `acceptEdits`, with every other tool call through the policy in `lib/workbench/policy.ts` |
| Codex permissions | `--dangerously-bypass-approvals-and-sandbox`, `sandbox_mode=danger-full-access` | Plan: `--sandbox read-only`. Build: `--sandbox workspace-write` with network on. `approval_policy=never` |
| Agent environment | Full engine `process.env` (database URL, encryption key, any API keys) | Minimal allowlist; API keys dropped so subscriptions are used |
| System prompt | "You are an expert web developer building a Next.js application. Use Next.js 15 App Router…" for every project | Imported repos get instructions to treat the existing architecture as authoritative, never migrate frameworks, leave git, deploys and live databases to the workspace |
| Run modes | Removed in 3.1 | `mode: plan or build` on `POST /api/chat/:id/act`, for Claude Code and Codex |
| Plan safety | None | Working tree fingerprint before and after; a plan run that changed anything is reported and not committed |
| `.gitignore` | Appends about 20 lines on every checkpoint | Imported repos: untouched; local excludes go to `.git/info/exclude` |
| Checkpoints | `git rm --cached` on `dist`, `build`, `out` and others before every commit | Skipped for imported repos |
| Branch | Renames the branch to `main` when it initialises | Imported repos keep their branch |
| Push | Pushes to the default branch; on any error retries with `--force` | Force fallback removed (the gateway does not use this route at all) |
| Preview | Scaffolds Next.js when `package.json` is missing, may move files out of subfolders, writes `public/__claudable_inspector.js`, runs `npm run dev` | Imported repos: none of that; runs the detected script; Next.js dev servers bound to 127.0.0.1 |
| Preview install | `npm install` with the engine's environment; under `next start` that is `NODE_ENV=production`, which skips devDependencies (no `vite` binary) | Lockfile install first (`npm ci`, `--frozen-lockfile`), clean environment, `NODE_ENV=development` |
| Models | Static lists; unknown ids silently replaced with the default | Well-formed ids detected from the account pass through; `GET /api/workbench/models` reports what each signed-in CLI offers |
| Codex settings | Six settings Codex 0.172 no longer recognises, which add a warning event to every run | Removed |
| Codex sign-in | `codex login` (browser redirect to localhost on the dev machine, so it fails from a phone) | `codex login --device-auth` with code parsing |
| Inspector script | Written into the project | Served at `GET /api/workbench/inspector` for the gateway's preview proxy to inject |
| Run instructions | Plan and build instructions in the system prompt | Sent with each request in a `<workbench-run-instructions>` block. Claude Code reuses a resumed session's original system prompt, so a build run in a session that began as a plan run used to receive plan instructions |
| Reply style | None | `replyStyle: friendly or detailed` on `POST /api/chat/:id/act`. Friendly (the default) asks for a plain summary first, little routine technical detail, an occasional offer of more, and lets Plan answer a plain question without a plan |
| Model reporting | `POST /act` returns only the request id | Also returns `model` and `modelName`, the model the engine actually ran, so replies can be labelled with it |
| Smarter, leaner runs (0010) | A custom system prompt; repo settings could widen the tool policy; knowledge sent with every message; no usage reading | Claude Code's own coding prompt with the workspace rules appended; managed lockdown of repo permission rules, hooks and MCP servers; context sent per session and on change; skills from a local plugin folder (read-only to agents); usage limits and model errors reported to the gateway; plan usage read without spending usage; an exact version the account offers runs as itself |
| Machine tools | Agents guess what is installed | Run instructions name the design and media tools found on PATH (ImageMagick, ffmpeg, cwebp, pngquant, optipng, jpegoptim, rsvg-convert, potrace, exiftool, rg), so agents use them instead of installing packages |
| Low-memory builds | `next build` peaked above 3 GB and failed on a 4 GB server | With WB_LOW_MEMORY_BUILD=1 (set by setup.sh on machines under 12 GB) the build skips its own type check and lint, uses webpack memory optimizations and one CPU: about 1.8 GB peak |
| Codex sandbox check | On Ubuntu 24.04 Codex's sandbox (bubblewrap) can't start, so every write was refused | The engine checks once whether the sandbox starts; if not, Codex runs inside the workspace's own isolation. The installer also allows bubblewrap through AppArmor so the real sandbox works |
| Rejected sign-in | When the Claude sign-in expired or was refused, the run kept retrying and looked like it was working | A refused sign-in stops the run within seconds with a clear message, and the status reports Claude as signed out until a run succeeds again. Busy or rate-limited retries show as a notice instead |

## Tests

Upstream's own checks still pass with the patches (`check-models`, `check-effort`, `check-agent-auth`, `check-agent-runs`, `check-preview-stop`); two were adjusted where behaviour changed on purpose (Codex device sign-in; the agent-run check names the test endpoint variables it lets through). `scripts/check-workbench.cjs` adds the safety checks, using the real Claude Code CLI against a scripted local model.

```bash
cd engine/claudable
node scripts/check-workbench.cjs
node scripts/check-agent-runs.cjs
```

## Upgrading Claudable

1. `cd engine/claudable && git fetch origin`
2. `git rebase --onto <new upstream commit> 321469f workbench` and resolve any conflicts in the upstream files listed above.
3. Run all the `scripts/check-*.cjs` files.
4. `git format-patch <new upstream commit>..workbench -o ../patches` (remove the old patch files first), update `engine/UPSTREAM`, rebuild.

Conflicts are expected mainly in `lib/services/cli/claude.ts`, `lib/services/cli/codex.ts` and `lib/services/preview.ts`. If upstream ever adds its own run modes or permission settings, prefer theirs and keep the policy hook.

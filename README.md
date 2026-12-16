# Command Handler

CommandHandler.com. Internally the code and server still use the name "workbench" (repository, service, folders).

A private, single-owner coding workspace for your existing GitHub projects. Open it on your iPhone or a laptop, pick a repository, plan a change, build it, watch the preview update, review the diff, then send it to GitHub (alongside Lovable) and deploy a preview through Vercel. Auto picks the Claude model and effort for each request and keeps an eye on your plan limits; your rules, the repo's AGENTS.md and skills exported from Lovable shape what the agent does. It updates itself from Settings.

It runs on a machine you own and uses the Claude and ChatGPT subscriptions you already pay for, through each vendor's official command-line agent. There are no builder credits and no API billing.

```
 iPhone / laptop ──Tailscale──▶ gateway :8787 ─────loopback────▶ engine :3000   (patched Claudable)
                                gateway :8790-8799 ──loopback──▶ preview dev servers
                                   │                                  │
                                   ├─ owner sign-in, approvals,       ├─ Claude Code (Agent SDK), Codex CLI
                                   │  audit log, GitHub, Vercel,      ├─ streaming, stop, checkpoints, diffs
                                   │  database restores               └─ previews, type checks
                                   └─ serves this UI
```

![Workbench on an iPhone: chat with a plan ready to approve, the live preview, and the diff against main](docs/screenshots/workbench-iphone.png)

## What is in this repository

| Folder | What it is |
| --- | --- |
| `engine/` | The coding engine: [Claudable](https://github.com/anymorph-ai/Claudable) v3.2.1, pinned in `engine/UPSTREAM`, plus seven small patches in `engine/patches/`. `scripts/setup.sh` fetches it and applies them. |
| `gateway/` | A Node server with no runtime dependencies. Owner authentication, the documented API, GitHub import and safe pushes, Vercel deploys, the authenticated preview proxy, the run supervisor, approvals, the audit log and the Database panel. |
| `web/` | The React UI: three resizable panes on a desktop, four views (Chat, Preview, Code, Project) on a phone. |
| `scripts/` | `setup.sh`, `start.sh`, and the end-to-end tests in `scripts/test/`. |
| `deploy/` | launchd (macOS) and systemd (Linux) service files. |
| `docs/` | Setup, security, API, architecture, database migration, status and blockers. |

## Quick start

**On a cloud server (recommended):** one command sets up everything on Ubuntu, including a server that already runs other jobs. See [docs/SERVER.md](docs/SERVER.md).

**On a Mac mini or a Linux box you manage yourself:**

```bash
git clone <this repository> workbench && cd workbench
./scripts/setup.sh          # fetches and patches Claudable, builds everything, asks for your passphrase
claude auth login           # your Claude subscription
codex login --device-auth   # your ChatGPT account
./scripts/start.sh
```

Then follow [docs/SETUP.md](docs/SETUP.md) to reach it from your iPhone over Tailscale and add it to your home screen.

## How a change flows

1. **Import** a repository. It is cloned with its full history. Agents work on a local working branch, and the app keeps it in step with your base branch (usually `main`) on GitHub: changes made elsewhere, like Lovable, come in with Get latest (automatically when nothing here could be lost), and Send puts your work straight on `main`. Projects can switch to pull requests instead.
2. **Plan.** The agent reads the code and proposes a plan. It cannot write: the agent runs in read-only mode, a tool policy refuses writes, and a third check confirms the working tree did not change.
3. **Build.** After you approve the plan, the agent edits files inside the project only. Each run ends in a git checkpoint, then the type check runs and, if you allow it, one bounded repair attempt.
4. **Review** the diff against your base branch, the live preview and the checks. Restore any checkpoint without losing history.
5. **Ship.** Sending to `main` (or pushing a branch for a pull request), deploying a Vercel preview, and the separate production deploy each need you to type a confirmation phrase. Pushes never force, so nothing on GitHub is ever overwritten.

## Status

Every feature is labelled in [docs/STATUS.md](docs/STATUS.md) as connected and tested, implemented but awaiting credentials, requiring backend work, or planned only. What still stands between this and full use on your phone is in [docs/BLOCKERS.md](docs/BLOCKERS.md).

## Documentation

- [docs/SERVER.md](docs/SERVER.md): one-command install on an Ubuntu cloud server, shared safely with other jobs
- [docs/SETUP.md](docs/SETUP.md): running it on a persistent machine, Tailscale, the iPhone home screen, agent sign-in
- [docs/LOVABLE.md](docs/LOVABLE.md): working on the same project in Command Handler and Lovable without the two drifting apart
- [docs/SECURITY.md](docs/SECURITY.md): threat model and every control in place
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit, and where planner and builder agents plug in later
- [docs/API.md](docs/API.md) and [docs/openapi.yaml](docs/openapi.yaml): the authenticated API
- [docs/ENGINE-PATCHES.md](docs/ENGINE-PATCHES.md): what was changed in Claudable and why, and how to upgrade it
- [docs/DATABASE.md](docs/DATABASE.md): moving Lovable Cloud databases into Supabase projects you own
- [docs/SHPBL.md](docs/SHPBL.md): the disabled SHPBL governance hook and how FAILSAFE fits
- [docs/DEPLOY.md](docs/DEPLOY.md): the GitHub-based deployment and machine migration procedure
- [docs/TESTING.md](docs/TESTING.md): the test suites and what each one proves

## License

The gateway, UI, scripts and docs are yours. Claudable is MIT licensed (copyright Opactor AI); the patches in `engine/patches/` modify it under that license.

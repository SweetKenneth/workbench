# Architecture

## The boundary

Claudable is a single Next.js app that does three things well: it runs coding agents (Claude Code through the Agent SDK, Codex through its CLI) with streaming, stop and reasoning effort; it checkpoints every agent turn in git; and it runs previews with error detection and type checks. It also assumes it is the only user on `localhost`, that every project is a Next.js app it scaffolded, and that pushing to the default branch is fine.

So the split is:

| Concern | Where it lives | Why |
| --- | --- | --- |
| Running agents, streaming, stopping, checkpoints, previews, file browsing, type checks | **Engine** (Claudable, patched) | Already built and working; reused as is wherever safe |
| Run modes, agent permissions, scrubbed environments, imported-repo protections, model detection | **Engine patches** | These change how agents are started, which only the engine can do |
| Authentication, API, GitHub import, branches, pushes, pull requests, Vercel, approvals, audit, databases, preview proxy, run supervision | **Gateway** | Must not depend on the engine being safe on its own, and must keep working across engine upgrades |
| UI | **Web**, served by the gateway | One private origin: no CORS, same-site cookies, works over Tailscale |

The engine is never reachable from outside the machine. The gateway is the only door.

## Why not a Lovable-built frontend

The original plan put the frontend in Lovable. A frontend hosted on a public domain would need cross-site cookies and CORS into a private backend, which weakens the authentication and still needs the backend on the internet or a second private route. Serving the UI from the gateway keeps one private origin and removes Lovable from the loop. The UI is still a portable static build (`web/dist`) talking to a documented API, so it can be hosted elsewhere later if that ever makes sense.

## A run, end to end

```
UI ── POST /api/v1/projects/:id/runs ──▶ gateway
        gateway: validate, refuse protected branch, governance check (off by default),
                 record head, start supervision, audit
        gateway ── POST /api/chat/:id/act {mode, agent, model, effort, requestId} ──▶ engine
        engine:  Claude Code (plan | acceptEdits + policy) or Codex (read-only | workspace-write)
                 in data/projects/<id>, environment scrubbed
        engine ── SSE: messages, tool steps, status ──▶ gateway ──▶ UI (merged with gateway events)
        engine:  build → checkpoint commit;  plan → tree fingerprint check
        gateway: on completion: changed files, outcome, audit; build → type check → bounded repair
```

The gateway follows the engine's event stream itself, so a run stays supervised (time limit, outcome, audit, repair) when the phone is asleep.

## Imported repositories

An imported repository carries `workbench.imported=true` in its local `.git/config`, which is never committed. The engine patches read that flag to:

- use framework-neutral agent instructions instead of "build a Next.js 15 app",
- never scaffold, restructure, or write the inspector file into the repository,
- keep the owner's `.gitignore` (local excludes go to `.git/info/exclude`),
- never untrack files the repository tracks (such as a committed `dist/`),
- install from the lockfile first so a preview does not rewrite it,
- run the detected dev script (`workbench.previewScript`).

## Plan and build today, separate agents later

A task is a sequence of stages: intent, plan, build, verify, approve, deploy. Today one agent and model carry both plan and build, chosen per project. `RunRecord` and `StageAssignment` in `gateway/src/runs.ts` already separate "which stage" from "which agent", and the plan run's text travels to the build run through the agent's resumed session. Assigning a different agent to building is a change to how `startRun` picks its agent for the build stage, not a restructure.

## Data

| Path | Contents |
| --- | --- |
| `engine/claudable/data/cc.db` | Engine database (projects, messages, checkpoints index) |
| `engine/claudable/data/projects/<id>/` | The working copies |
| `data/gateway/owner.json` | Passphrase hash |
| `data/gateway/sessions.json` | Session hashes |
| `data/gateway/secrets.json` | Encrypted tokens and database credentials |
| `data/gateway/projects/<id>.json` | Import metadata, profile, per-project settings, Vercel link |
| `data/gateway/runs/<id>.jsonl` | Run records |
| `data/gateway/audit.jsonl` | Hash-chained audit log |
| `data/gateway/db-sources/<id>/` | Uploaded database backups |

## Dependencies

- Gateway: none at runtime (Node 20+ standard library). TypeScript at build time.
- Web: React 19 and CodeMirror 6 (loaded only when a file opens). Vite at build time.
- Engine: Claudable's own dependencies, unchanged.

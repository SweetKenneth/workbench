# Tests

## What exists

| Suite | Runs against | Proves |
| --- | --- | --- |
| `engine/claudable/scripts/check-workbench.cjs` | Real Claude Agent SDK and Claude Code CLI, scripted model, fake `codex` | Plan refuses writes; build writes and checkpoints; policy refuses push and outside writes; imported repo keeps `.gitignore`, branch and `dist/`; Codex sandboxes; scrubbed env; model passthrough |
| Upstream `check-models`, `check-effort`, `check-agent-auth`, `check-agent-runs`, `check-preview-stop` | Same | Patches did not break Claudable's own behaviour |
| `scripts/test/e2e.mjs` (14 checks) | Live gateway and engine, real Claude Code CLI, scripted model, local bare repo as GitHub, real Vite dev server | Auth, import, plan, build, diagnostics, diff, policy, authenticated preview with bridge, push with approval, non-fast-forward refusal, protected branch, restore, stop, audit chain |
| `scripts/test/e2e-database.mjs` (7 checks) | Live gateway, PostgreSQL 16, stand-in Data API, FAILSAFE's own `restore.mjs` | Keys never returned, tamper detection, FAILSAFE restore and count check, pg_dump restore with auth users, FKs and RLS, safe failure on non-empty target, migrations |

## Running the end-to-end suites

They expect a test stack: a scripted model, the engine pointed at it, and the gateway pointed at local bare repositories.

```bash
# 1. Scripted model and a test git host
node scripts/test/fake-model.mjs 4599 &    # GET /__system lists the instructions the agent was sent
mkdir -p /tmp/wbtest/remotes/kenneth
#    create a small app repository and push it to /tmp/wbtest/remotes/kenneth/demo-app.git (bare)

# 2. Engine, isolated from your real data and sign-ins
cd engine/claudable
DATABASE_URL=file:/tmp/wbtest/engine.db npx prisma db push --skip-generate
env DATABASE_URL=file:/tmp/wbtest/engine.db PROJECTS_DIR=/tmp/wbtest/projects \
    ANTHROPIC_BASE_URL=http://127.0.0.1:4599 ANTHROPIC_API_KEY=test-key \
    WORKBENCH_AGENT_ENV_PASSTHROUGH=ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY \
    CLAUDE_CONFIG_DIR=/tmp/wbtest/claude-config CODEX_HOME=/tmp/wbtest/codex-home \
    npx next start -H 127.0.0.1 -p 3000 &

# 3. Gateway against the test git host
cd ../../gateway
export WORKBENCH_SECRET_KEY=$(openssl rand -base64 32)
echo "correct horse battery staple" | WORKBENCH_DATA_DIR=/tmp/wbtest/gateway-data npm run --silent set-passphrase
WORKBENCH_DATA_DIR=/tmp/wbtest/gateway-data WORKBENCH_GIT_HOST=file:///tmp/wbtest/remotes \
  WORKBENCH_TEST_ALLOW_LOCAL_DB=1 node dist/src/server.js &

# 4. Suites
node scripts/test/e2e.mjs
node scripts/test/e2e-database.mjs <projectId> /tmp/wbtest/db   # needs the fixtures described in the script header
# GitHub sync with Lovable stood in for by a second clone (16 checks, makes its own throwaway repository),
# including the catch-up every run does before the agent starts
node scripts/test/e2e-sync.mjs

# Requests that used to stop the gateway, file paths outside the project or in .git, compressed assets (6 checks)
node scripts/test/e2e-hardening.mjs [gatewayUrl] [projectId]

# Auto model choice, repo settings lockdown, knowledge, skills, limit fallback, removal, updates (10 checks).
# Start the gateway with WORKBENCH_SELF_UPDATE=1, WORKBENCH_UPDATE_STATE_DIR and WORKBENCH_UPDATE_REQUEST
# pointing at test folders, and WORKBENCH_AGENT_PLUGIN_DIR set for both engine and gateway.
node scripts/test/e2e-agent.mjs

# Auto's picks on their own (after building the gateway, no stack needed)
node scripts/test/unit-auto.mjs

# The root update job against a stand-in installer. Writes to /etc and /var/lib: throwaway containers only
WB_TEST_CONTAINER=1 bash scripts/test/selfupdate-check.sh

# Image Studio against a stand-in Cloudflare API (start the gateway with WORKBENCH_CLOUDFLARE_API=http://127.0.0.1:4610)
node scripts/test/e2e-images.mjs <projectId>

# Music library: upload, byte-range streaming, refusals, removal (5 checks)
node scripts/test/e2e-music.mjs

# Rejected sign-in: the run stops within seconds with one clear message, status shows signed out,
# and a good run clears it (3 checks; uses the fake model's 401 scenario)
node scripts/test/e2e-signin.mjs

# Git lock files: a lock left by a killed git is cleared, one held by a running git is waited for
# and never removed, 24 jobs at once don't collide, startup sweep (5 checks, after building the gateway)
node scripts/test/unit-gitlock.mjs

# Independent projects (10 checks): new projects with their own repository (no backend, an existing
# Supabase, a new one made through the Management API stand-in, the plan limit), the new project's
# live preview, Copy and continue with unsent and unsaved work, copying straight from GitHub, and
# switching the code to your own Supabase. The gateway must run with
#   WORKBENCH_SUPABASE_API_URL=http://127.0.0.1:4610 WORKBENCH_TEST_ALLOW_LOCAL_DB=1
#   WORKBENCH_SUPABASE_POLL_MS=200 WORKBENCH_LOCAL_GIT_OWNER=me
node scripts/test/e2e-independent.mjs
```

`WORKBENCH_AGENT_ENV_PASSTHROUGH`, `WORKBENCH_GIT_HOST` and `WORKBENCH_TEST_ALLOW_LOCAL_DB` exist for tests. Do not set them on the real machine.

## Not covered by automated tests

A real subscription run on either agent, real GitHub and Vercel calls, a real Lovable export file, a physical iPhone, and the editor and keyboard shortcuts in the UI. docs/STATUS.md marks each of these.

## Download-link test

`node scripts/test/download-link.mjs /tmp/wbtest/db/lovable-export.backup` (after `npm run build` in `gateway/`). Serves the fixture from a local stand-in storage host and checks redirects, blocked private addresses, expired links, cut-off transfers, hashing and recognition of the Lovable export. `WORKBENCH_TEST_ALLOW_LOCAL_LINKS=1` is set by the test only, to allow `http://127.0.0.1`.

## FAILSAFE end-to-end test

`node scripts/test/e2e-failsafe.mjs` (after `npm run build` in `gateway/`). Needs PostgreSQL on 127.0.0.1:5433 (user `postgres`, trust) with pgvector, `deno`, and the PostgreSQL 17 client (the test puts `/usr/lib/postgresql/17/bin` first, as the server installer does). It builds a Supabase-shaped source app (`scripts/test/fixtures/`) with logins and a passkey, a sign-up trigger, a `brain` schema with vectors, storage policies, realtime, Vault and a scheduled job, runs the generated capture function under Deno against stand-ins for Storage, REST and the Management API (`scripts/test/fake-supabase.mjs`), and moves everything into an empty Supabase-shaped target. 11 checks.

## FAILSAFE kit end-to-end test

`node scripts/test/e2e-kit.mjs`. Same needs as the FAILSAFE test, plus network for Deno to fetch `npm:postgres` once (set `DENO_TLS_CA_STORE=system` behind a proxy). Runs the kit's edge function under Deno against a Supabase-shaped app, drives it with the admin page's own runner, checks the zip with `unzip -t`, imports the backup into Workbench by link and by zip, restores into an empty target and copies storage and secrets. 9 checks.

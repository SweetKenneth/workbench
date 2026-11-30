# SHPBL and FAILSAFE integration

Off by default. Nothing in this document runs until it is implemented and tested.

## The hook

The workspace pipeline already has SHPBL's shape:

```
Intent → Plan → Build → Verify → Approve → Deploy
         plan run  build run  type check,  typed       Vercel
                   checkpoint  repair,      approval    preview or
                               diff review              production
```

`gateway/src/governance.ts` defines one interface:

```ts
interface GovernanceProvider {
  name: string;
  check(request: { stage: 'intent' | 'plan' | 'build' | 'verify' | 'approve' | 'deploy' | 'database';
                   projectId: string; summary: string; detail?: Record<string, unknown> })
    : Promise<{ allowed: boolean; reason: string; provider: string; evidence?: Record<string, unknown> }>;
}
```

`governanceCheck()` is already called before every run. With `WORKBENCH_GOVERNANCE=off` it always allows and records nothing extra. With `WORKBENCH_GOVERNANCE=shpbl` the current placeholder allows only the read-only stages and **blocks** build, deploy and database stages with a message saying the adapter is not written. It refuses to pretend.

## What the SHPBL adapter should do

1. **Build:** ask SHPBL for Build Intent approval for novel work (the Human Loop Amendment), keyed to the run's prompt and the repository; record the intent id as evidence.
2. **Approve and deploy:** require a BUILT-GREEN verdict from SHPBL's gauntlet for the pushed head before a production deploy; record the verdict as evidence.
3. **Database:** take a FAILSAFE backup of the target before a restore or migration, and refuse if the backup does not seal; record the backup id.

The calls to add are in the routes for runs, `vercel/deploy`, and `database/steps`, next to the existing approvals. The adapter talks to SHPBL over its HTTP API with a token kept in the gateway's encrypted store, like the GitHub token.

## FAILSAFE today

The Database panel already reads FAILSAFE recovery sets (`MANIFEST.json`, kind `shpbl.failsafe.backup`, version 1) and runs FAILSAFE's own `restore.mjs`. Tested with a set generated from shpbl-master's `restore-script.ts`. See docs/DATABASE.md.

## FAILSAFE v2 (next session)

To make FAILSAFE the one tool installed in every Lovable Cloud app, it needs:

- to run as a Supabase edge function inside each app, not inside SHPBL's TanStack server and Governor;
- to carry auth users with password hashes and storage file bytes, which the Data API cannot reach (a direct database connection from the edge function is the likely route);
- a manifest version 2 that adds `auth` and `storage` sections. The workspace reader ignores sections it does not know, so v1 sets keep working and v2 sets still restore their rows until the reader learns the new sections;
- one test against a real Lovable Cloud app before it is installed everywhere.

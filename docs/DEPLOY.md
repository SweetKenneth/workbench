# GitHub-based deployment and migration procedure

Two different things deploy here: **the workspace itself**, and **your apps** built with it. GitHub is the source of truth for both.

## The workspace

1. Create a private repository, for example `SweetKenneth/workbench`, and push this folder to it. `.gitignore` already keeps out `node_modules`, builds, `data/`, `workbench.env` and the fetched engine.
2. On the dev machine: `git clone` it and run `./scripts/setup.sh` (docs/SETUP.md).
3. Updating: commit changes to the repository, then on the machine `git pull && ./scripts/setup.sh` and restart the service. `setup.sh` is safe to run repeatedly: it rebuilds and leaves `workbench.env` and your data alone.
4. Engine updates follow docs/ENGINE-PATCHES.md: rebase the patch branch, run the checks, export the patches, commit them here.

## Moving the workspace to a new machine

1. On the old machine, stop the service and copy two things separately: the `data/` folder and `engine/claudable/data/` (projects, history, settings, audit log, encrypted tokens), and `workbench.env` (the key that decrypts the tokens). Use different channels for the two (for example an encrypted drive for `data/`, a password manager for the key).
2. On the new machine: clone the repository, put `workbench.env` and the data folders back in place, run `./scripts/setup.sh`, sign the agents in again (`claude auth login`, `codex login --device-auth`), and start.
3. Projects whose working branches were pushed can also simply be imported again from GitHub instead of copying their folders.
4. On the old machine, remove `workbench.env`, the data folders and the agents' sign-ins (`claude auth logout`, `codex logout`).

## Your apps

```
GitHub default branch ──import──▶ workspace working branch (wb/...)
                                   plan → build → checkpoints → review
                       ◀──push (approval, never force)──
GitHub wb/... branch ──Vercel preview deploy (approval)──▶ preview URL
GitHub pull request ──you review and merge on GitHub──▶ default branch
Vercel production ◀── Vercel's Git integration on merge, or the workspace's production deploy (separate approval) of the default branch as it is on GitHub
```

- The workspace never pushes to the default branch or any protected branch, never force-pushes, and builds production only from the default branch on GitHub. What reaches production has always been merged on GitHub first.
- Start the next change on a fresh working branch from Ship > New working branch; it starts from the latest default branch on GitHub.

## Moving an app off Lovable

1. Make sure the app's code is in GitHub (Lovable's GitHub connection), then import it here.
2. Move its database (docs/DATABASE.md) into a Supabase project you own.
3. On a working branch, have the agent point the app at the new Supabase project through env variables. Push, deploy a Vercel preview, test it.
4. Set the same env variables in the Vercel project, merge the pull request, and let production deploy.
5. Only then remove Lovable Cloud from the Lovable project, after downloading its export.

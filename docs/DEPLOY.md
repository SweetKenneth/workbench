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
Straight to main (the default, works alongside Lovable):

GitHub main ──Get latest (automatic when nothing here could be lost)──▶ workspace
                                   plan → build → checkpoints → review
GitHub main ◀──Send (approval, brings in newer GitHub commits first, never force)──
Lovable, Vercel and anything else that follows main pick it up from there

Pull request mode (Ship > Send goes to > Pull request):

workspace working branch (wb/...) ──push (approval, never force)──▶ GitHub wb/... branch
GitHub pull request ──you review and merge on GitHub──▶ main
```

- Nothing is ever force-pushed. If GitHub moved on while sending, the newer commits are brought in and the send tries again.
- When GitHub and the workspace changed the same lines, nothing is changed until you choose: let the agent combine them, use GitHub's version (your work stays on its own branch), or send yours as a pull request. Files with conflict marks are never sent.
- If GitHub protects `main` (pull requests required), Send says so and the project switches to pull requests with one tap.
- If Vercel deploys `main` to production, sending to `main` goes live; the confirmation says so.

## Moving an app off Lovable

1. Make sure the app's code is in GitHub (Lovable's GitHub connection), then import it here.
2. Move its database (docs/DATABASE.md) into a Supabase project you own.
3. On a working branch, have the agent point the app at the new Supabase project through env variables. Push, deploy a Vercel preview, test it.
4. Set the same env variables in the Vercel project, merge the pull request, and let production deploy.
5. Only then remove Lovable Cloud from the Lovable project, after downloading its export.

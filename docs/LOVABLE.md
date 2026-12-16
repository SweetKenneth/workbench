# Using Command Handler with Lovable

Command Handler and Lovable work on the same GitHub repository and the same branch, `main`.

- **Lovable** follows `main` automatically. It commits its edits there and pulls in anything pushed there.
- **Command Handler** works in its own copy on your server. Your work goes to `main` only when you tap **Send to main**. It never force-pushes, rebases or squashes, which is what Lovable needs from anything else that writes to `main`.

**The one rule: use one at a time.** If both sides change `main` before either has seen the other's change, Lovable reports that it and GitHub have diverged. It then parks its own new edits on a branch called `lovable-sync`. Finish in one tool before you start in the other, and you never see this.

## First time: add the project

1. In Lovable, check the project is connected to GitHub (its GitHub settings name the repository).
2. In Command Handler, go to **More > Connections > GitHub** and save a token that can write to that repository. Use either:
   - a fine-grained token with **Contents: Read and write** on the repository, or
   - a classic token with `repo`.
3. Go to **Projects > + > From GitHub**, pick the repository, then pick **Work in this repository**.
4. Open **More > Ship and deploy** and check that **Send goes to** is set to `main` (it is by default).

## Each session in Command Handler

1. Make sure Lovable isn't in the middle of an edit (its last reply has finished).
2. Open the project in Command Handler.
   - It checks GitHub as it opens and brings in Lovable's latest by itself.
   - Every run checks again before the agent starts, so the agent always builds on top of Lovable's work.
3. Work: plan, build, look at the preview.
4. Send whenever something works, and at the end of the session at the latest:
   1. Go to **More > Ship and deploy** and tap **Send to main**. Home also shows a **Send to main** button whenever something is waiting.
   2. Approve.
   3. Wait for the Ship card to say *GitHub's main has everything here. Safe to switch to Lovable.* Home's project card then shows **✓ on GitHub**.

   Until you send, the only copy of the work is on your server.

## Switching to Lovable

1. Open the project in Lovable and give it a moment to pull in the new commits.
2. Before you type a prompt, check that Lovable's GitHub sync status says it's up to date, or that your change shows in its code.
3. Work in Lovable as usual.

## Coming back to Command Handler

1. Let Lovable finish its last edit.
2. Open Command Handler. What happens next depends on whether anything is still waiting to be sent:
   - **Nothing waiting:** Lovable's changes come in by themselves.
   - **Something waiting:** Home shows *GitHub has N changes you don't have yet*. Tap **Get them**, or just start a run: the run brings them in first. If the same lines changed on both sides, the run still goes ahead and the Ship screen asks how to combine them before anything is sent.

## When something goes off script

**"GitHub and this workspace both changed …"**
The same lines were edited in both tools. Open **More > Ship and deploy** and pick one:
- **Let the agent combine them.** It keeps both sides where it can and prefers Lovable's side where they truly contradict.
- **Use GitHub's version.** Your Command Handler work stays on its own branch on the server.

**Lovable says it and GitHub have diverged**
Lovable put its edits on `lovable-sync`. To bring them back:
1. On GitHub, open a pull request from `lovable-sync` into `main`.
2. Merge it with a merge commit, not squash or rebase.
3. Tap **Get latest** in Command Handler.

**Send says GitHub only takes pull requests on `main`**
Branch protection is on. Either turn it off for this repository, or switch **Send goes to** to **Pull request**. With pull requests, you merge each one on GitHub, and Lovable sees the work once it's merged.

**Send says the token can't write to the repository**
Save a token with Contents: Read and write in **More > Connections > GitHub**.

**Database changes**
Lovable doesn't run new Supabase migration files or deploy changed edge functions when they arrive from GitHub. If a run adds files under `supabase/migrations` or changes `supabase/functions`, apply them in Supabase yourself:
- migrations: run them in the SQL editor;
- edge functions: deploy them with the Supabase CLI.

## Never

- Force-push, rebase or squash commits that are already on `main`. Command Handler never does. Don't do it from anywhere else either.
- Rename or move the repository to somewhere Lovable isn't connected. That disconnects the project in Lovable.

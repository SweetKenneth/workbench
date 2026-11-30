# What still blocks full use

Short list, in the order you will hit them.

1. **An always-on machine.** The engine runs agents and dev servers, so it needs a computer that stays on: a Mac mini, a spare laptop, or a small Linux server or VM. Node 20 or newer, git, and about 10 GB free. I do not know yet which machine you will use; docs/SETUP.md covers macOS and Linux.

2. **Tailscale on that machine and on your iPhone.** This is how the phone reaches the workspace without exposing it to the internet. Free for personal use.

3. **Agent sign-ins on that machine.** `claude auth login` with your Claude subscription and `codex login --device-auth` with your ChatGPT account. Both can also be started from Settings > Agents in the workspace. Until then, runs fail with a "not signed in" message and the model menus show the signed-out lists.

4. **GitHub token.** A fine-grained personal access token limited to the repositories you want in the workspace, with Contents and Pull requests set to read and write. Without it, only public repositories import and nothing can be pushed.

5. **Vercel token** (optional until you deploy from the phone), plus linking each project to its Vercel project once.

6. **For the Lovable Cloud database moves:** PostgreSQL client tools 15 or newer on the machine (`brew install libpq` on macOS, `apt install postgresql-client` on Linux), a new Supabase project you own for each app, its database connection string and service role key, and the database export downloaded from each Lovable project. Storage bucket files and edge function secrets still move by hand.

7. **A first real run on each agent.** The full pipeline was tested with the real Claude Code CLI and a scripted model. The first run with your actual subscription, and the first Codex run, are the remaining unknowns. If a model name your plan does not include is selected, the CLI reports it and the run fails cleanly.

8. **A physical iPhone check.** Layout was verified in Chromium's iPhone emulation, portrait and landscape. Safari's keyboard behaviour and tapping elements in the preview need a real device.

Nothing in this list needs Lovable or any new paid service.

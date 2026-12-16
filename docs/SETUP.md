# Running Workbench on a persistent machine

The workspace has two processes: the **engine** (patched Claudable, on `127.0.0.1:3000`) and the **gateway** (on `127.0.0.1:8787`, plus one preview port per running preview in `8790-8799`). Nothing listens on your network until you choose how your phone reaches it.

## 1. Pick the machine

Any always-on Mac or Linux machine you control. A Mac mini is the easiest. A cloud VM works too, but keep it private (Tailscale only, no public ports).

Isolation, strongest first:

1. **A machine or VM used only for this.** Agents run shell commands as the user that runs the engine; on a dedicated machine there is nothing else for them to reach.
2. **A dedicated user account** on a shared machine. On Linux, `deploy/workbench.service` runs as an unprivileged `workbench` user with a read-only system and a private home. On macOS, create a standard user named `workbench` in System Settings > Users & Groups and install everything while logged in as it.
3. Your own account. It works, but the agents can then read anything your account can.

## 2. Install the prerequisites

macOS (with Homebrew):

```bash
brew install node git
brew install libpq && brew link --force libpq     # psql and pg_restore, only for database moves
npm install -g @anthropic-ai/claude-code @openai/codex
```

Linux (Debian or Ubuntu):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git postgresql-client
sudo npm install -g @anthropic-ai/claude-code @openai/codex
```

Install Tailscale on the machine (https://tailscale.com/download) and sign in. Install the Tailscale app on your iPhone and sign in to the same account.

## 3. Get the code and build it

```bash
git clone https://github.com/SweetKenneth/<your-workbench-repo>.git ~/workbench
cd ~/workbench
./scripts/setup.sh
```

`setup.sh` fetches Claudable at the pinned commit, applies the patches, installs and builds the engine, gateway and UI, creates `workbench.env` with a new secret key, and asks for your owner passphrase (12 characters or more). It takes a few minutes the first time.

## 4. Sign the agents in

On the machine:

```bash
claude auth login            # choose your Claude subscription
codex login --device-auth    # opens a page where you enter a one-time code
```

Or later, from the workspace: Settings > Agents > Sign in. Codex shows a code to enter at auth.openai.com, which works from your phone. Claude shows a sign-in page that ends with a code to paste back.

Do not set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` on this machine. With them set, the CLIs bill the API instead of your subscriptions. `start.sh` removes them before starting the engine, and the engine removes them again before starting any agent.

## 5. Start it

Foreground, for a first try:

```bash
./scripts/start.sh
```

Open `http://127.0.0.1:8787` on that machine and sign in.

As a service that survives reboots:

- macOS: edit the two paths in `deploy/com.workbench.plist`, copy it to `~/Library/LaunchAgents/`, then `launchctl load -w ~/Library/LaunchAgents/com.workbench.plist`.
- Linux: copy `deploy/workbench.service` to `/etc/systemd/system/`, then `sudo systemctl enable --now workbench`.

Logs are in `data/logs/` (engine) and the service's own log (gateway).

## 6. Reach it from your iPhone

### Recommended: HTTPS through Tailscale Serve

The gateway stays on loopback and Tailscale publishes it to your devices only, with a real certificate.

```bash
# On the machine; replace box.your-tailnet.ts.net with the machine's Tailscale name
tailscale serve --bg --https=443 http://127.0.0.1:8787
for p in $(seq 8790 8799); do tailscale serve --bg --https=$p http://127.0.0.1:$p; done
```

Then add to `workbench.env` and restart:

```
WORKBENCH_PUBLIC_ORIGIN=https://box.your-tailnet.ts.net
WORKBENCH_PREVIEW_ORIGIN=https://box.your-tailnet.ts.net:{port}
WORKBENCH_TRUST_PROXY=1
```

Open `https://box.your-tailnet.ts.net` in Safari on the phone.

### Simpler: bind to the Tailscale address

```
WORKBENCH_BIND_HOST=100.x.y.z     # the machine's Tailscale IPv4, from `tailscale ip -4`
```

Restart and open `http://100.x.y.z:8787`. Traffic is still encrypted by Tailscale's WireGuard tunnel. Safari treats the page as not secure, so a few browser features that need HTTPS are unavailable; the workspace does not depend on them.

The gateway refuses to start on any other address unless you set `WORKBENCH_ALLOW_PUBLIC_BIND=yes-i-understand-the-risk`. Do not.

### Add it to the home screen

In Safari: Share > Add to Home Screen. It opens full screen like an app, with the status bar and the home indicator kept clear.

## 7. Connect GitHub and Vercel

Settings > Connections.

- **GitHub:** create a fine-grained token at github.com/settings/personal-access-tokens. Repository access: only the repositories you want here. Permissions: Contents read and write, Pull requests read and write, Metadata read. To make new projects and copies from the app, the token also needs to create repositories: a fine-grained token with "All repositories" and Administration read and write, or a classic token with the `repo` scope.
- **Vercel:** create a token at vercel.com/account/tokens, scoped to the team that owns your projects. Add the team id if your projects live in a team.

Tokens are encrypted on the machine with the key in `workbench.env` and never shown again.

## Day to day

- Update the workspace: `git pull && ./scripts/setup.sh`, then restart the service.
- Back up: the `data/` folder (projects, settings, audit log, encrypted tokens) and `workbench.env` (the key that decrypts the tokens). Keep them apart.
- Change or reset the passphrase: on a server installed with `server-bootstrap.sh`, type `workbench passphrase` in the console; elsewhere `cd gateway && npm run set-passphrase`. Every device is signed out right away, even while Workbench is running.
- Lost the phone: Settings > Security > Sign out everywhere from another device, or change the passphrase on the machine.

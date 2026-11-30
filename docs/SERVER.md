# Running Workbench on a cloud server

One command sets up Workbench on an Ubuntu server, including one that already runs other jobs (like the `crckbl-czds` zone ingest). The script is `scripts/server-bootstrap.sh`. It checks the server first and changes nothing until you say yes.

What it guarantees on a shared server:

- Workbench runs as its own user with its own Node.js. The system Node.js, your firewall, SSH settings and existing Tailscale settings are left alone.
- Its memory is capped (about 2.8 GB on a 4 GB server, 40% of RAM on bigger ones), it gets less CPU and disk priority than everything else, and is the first thing stopped if memory runs out. Your ingest always wins.
- The agents can't see `/root`, other users' homes, `/opt` (your `/opt/czds` scripts), `/srv`, `/data`, other disks under `/mnt`, or database directories.
- Nothing is opened to the internet. Workbench listens on the server itself and Tailscale publishes it to your devices only.

## Fit check for crckbl-czds (CPX21: 3 vCPU, 4 GB RAM, 80 GB disk)

- **Disk: add a Volume first.** The system disk had 17 GB free. Workbench needs about 3 GB plus 0.5 to 2 GB per project, and a full disk would stop the ingest. A 40 to 50 GB Volume holds all of Workbench, so it can never touch the ingest's disk.
- **Memory: workable, with a swapfile.** Workbench is capped near 2.8 GB. Builds and previews will feel slower while the ingest runs. The swapfile below (on the Volume, not the system disk) absorbs spikes. If it still feels slow, resize the server to 8 GB RAM in the Hetzner console. Pick the "CPU and RAM only" resize, so you can still go back to the smaller plan later.

## 1. Attach a Volume (Hetzner console, 2 minutes)

Server `crckbl-czds` > Volumes > Create Volume: 50 GB, mount option **Automatic**, file system **ext4**. Then note the mount path in the server's terminal:

```bash
df -h | grep HC_Volume        # e.g. /mnt/HC_Volume_101234567
```

Optional swapfile on the Volume (replace the path):

```bash
V=/mnt/HC_Volume_101234567
fallocate -l 4G $V/swapfile && chmod 600 $V/swapfile && mkswap $V/swapfile && swapon $V/swapfile
echo "$V/swapfile none swap sw,nofail 0 0" >> /etc/fstab
```

## 2. Make a read-only GitHub token (iPhone, 2 minutes)

GitHub > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token:

- Repository access: Only select repositories > `SweetKenneth/workbench`
- Permissions: Contents > **Read-only** (nothing else)
- Expiration: 7 days

It's used once to download the code and is never saved on the server. For later updates, make a fresh one the same way.

## 3. Run the install

Use SSH from the iPhone (Termius or Blink) rather than the Hetzner web console, which is unreliable with pasted text. Logged in as root, paste this, with your Volume path:

```bash
read -rsp "GitHub token: " WB_GITHUB_TOKEN; echo; export WB_GITHUB_TOKEN
curl -fsSL -H "Authorization: token $WB_GITHUB_TOKEN" https://raw.githubusercontent.com/SweetKenneth/workbench/main/scripts/server-bootstrap.sh -o /root/wb-bootstrap.sh \
  && WB_HOME=/mnt/HC_Volume_101234567/workbench bash /root/wb-bootstrap.sh
```

It asks you to confirm after the server check, then to set your Workbench passphrase, and, the first time, to sign the server into Tailscale (it prints a link; open it on the iPhone). Expect 10 to 15 minutes, mostly the build.

If Tailscale says HTTPS isn't enabled: Tailscale admin console > DNS > enable HTTPS Certificates, then run the last line again. Until then the script falls back to the server's private Tailscale address.

## 4. Sign in the agents

```bash
workbench signin
```

Claude Code and Codex each print a link and a code. Finish both on the iPhone. Your subscriptions are used, never API keys.

## 5. Open it

On the iPhone, with the Tailscale app connected, open the address the script printed (`https://crckbl-czds.<your-tailnet>.ts.net`). In Safari: Share > Add to Home Screen.

## Everyday

```bash
workbench status     # running? memory and CPU use
workbench logs       # last 100 lines of the service and engine logs
workbench restart | stop | start
```

To update after new commits: make a fresh token and repeat step 3. It pulls, rebuilds and restarts, and leaves your settings, projects and sign-ins alone.

## Why not Supabase or Vercel

Their functions start, answer and shut down within seconds or minutes. Workbench needs a machine that stays up, with the agent CLIs signed in, git working copies and dev servers running for previews.

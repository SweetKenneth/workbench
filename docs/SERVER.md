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

Server `crckbl-czds` > Volumes > Create Volume: 50 GB, mount option **Automatic**, file system **ext4**. The installer finds the Volume by itself, puts all of Workbench on it, and adds a 4 GB swapfile there if the server has none.

## 2 and 3. Sign in to GitHub and run the install

The Hetzner web console loses the Shift key on pasted text (`_` becomes `-`, `:` becomes `;`), so these commands avoid Shift characters entirely. Type or paste them one at a time, pressing Enter after each:

```
apt update
apt install -y gh
gh auth login -h github.com -p https -w
gh repo clone sweetkenneth/workbench /root/wbsrc
bash /root/wbsrc/scripts/server-bootstrap.sh
```

`gh auth login` asks a question (press Enter), then shows an 8-character code. In Chrome go to github.com/login/device, type the code and approve. The installer borrows that sign-in to download the code; it is not given to the Workbench user. Afterwards you can sign gh out with `gh auth logout -h github.com`.

From a normal SSH session (where Shift works) you can instead use a read-only token: `WB_GITHUB_TOKEN=<token> bash server-bootstrap.sh`.

Use a passphrase of lowercase letters and numbers only (at least 12 characters), since it is typed in the same console.

It asks you to confirm after the server check, then to set your Workbench passphrase, and, the first time, to sign the server into Tailscale (it prints a link; open it on the iPhone). Expect 10 to 15 minutes, mostly the build.

If Tailscale says HTTPS isn't enabled: Tailscale admin console > DNS > enable HTTPS Certificates, then run `bash /root/wb.sh` again. Until then the script falls back to the server's private Tailscale address.

## 4. Sign in the agents

```bash
workbench signin
```

Claude Code and Codex each print a link and a code. Finish both on the iPhone. Your subscriptions are used, never API keys.

## 5. Open it

On the iPhone, with the Tailscale app connected, open the address the script printed (`https://crckbl-czds.<your-tailnet>.ts.net`). In Safari: Share > Add to Home Screen.

## Updates from the app

After this console update, Command Handler updates itself: More > Updates shows what's new on GitHub, and Update now (type `update`) runs the installer on the server. It goes offline while it builds, usually 10 to 20 minutes, and the app reconnects by itself. Projects, chats, sign-ins and settings stay as they are. From the console the same job is `workbench update`, and `workbench update-log` follows it.

How it works: the installer sets up a root job (`/usr/local/sbin/workbench-self-update`, started by `workbench-update.path` when the app drops the file `data/update/request`). The job pulls `/root/wbsrc` and runs this installer, nothing else; the app can't choose what runs. Progress is written to `/var/lib/workbench-update`, which only root can write.

## Instructions and skills

More > Instructions and skills. Paste your Lovable project instructions into a project's rules, and your general rules into "rules for every project". In Lovable, Settings > Skills can download each of your workspace skills as a .zip; add those here and the agent uses them whenever a request matches. Lovable's own built-in skills can't be downloaded. A repository's AGENTS.md (Lovable writes its learned rules there) is read automatically.

## Everyday

```bash
workbench status     # running? memory and CPU use
workbench logs       # last 100 lines of the service and engine logs
workbench restart | stop | start
workbench update     # same as Update now in the app
workbench update-log # follow an update
workbench passphrase # forgot it? set a new one (signs every device out)
```

## Music

More > Music and intro. Upload MP3s from the phone's Files app; they're kept in `data/music` on the server (not in the repository, so nothing about them is public) and play only for you. iPhone only lets sound start from a tap, so the shuffle begins with your first tap after opening the app.

## Codex on Ubuntu 24.04

Codex keeps its edits inside the project with a Linux sandbox (bubblewrap), which Ubuntu 24.04 blocks by default. The installer allows it through AppArmor for bubblewrap only. If that ever fails, the engine notices and runs Codex inside the workspace's own isolation instead, so Codex can always write to the project.

## Image Studio (free)

More > Image Studio. It uses your own free Cloudflare account: Cloudflare gives 10,000 free Workers AI units a day, which is roughly a few hundred fast images. Create the account at dash.cloudflare.com, copy the Account ID from the right side of the Workers and Pages page, then My Profile > API Tokens > Create Token > Workers AI template. Paste both into the Studio's connect screen. The token is stored encrypted on the server and never sent to the browser. When the day's allowance runs out the Studio says so; it resets at midnight UTC.

## Design and media tools

The installer adds ImageMagick, ffmpeg, cwebp, pngquant, optipng, jpegoptim, rsvg-convert, potrace, exiftool and ripgrep. The agents are told which of these exist, so you can ask things like "make a favicon set from public/logo.png", "compress every image in public", "turn this PNG logo into an SVG" or "cut a 10 second clip from this video".

Video and music: there is no free API for either right now. Free tiers exist only inside their own websites, usually watermarked. Open models need a graphics card this server does not have.

To update after new commits: `cd /root/wbsrc` then `git pull`, then `bash /root/wbsrc/scripts/server-bootstrap.sh` (sign gh in again first if you signed it out). It pulls, rebuilds and restarts, and leaves your settings, projects and sign-ins alone.

## Why not Supabase or Vercel

Their functions start, answer and shut down within seconds or minutes. Workbench needs a machine that stays up, with the agent CLIs signed in, git working copies and dev servers running for previews.

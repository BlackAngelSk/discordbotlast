# Setup and Deployment Guide

This document explains how to install, configure, and launch the Discord bot in a clean and repeatable way.

## Requirements

Before you begin, make sure you have:

- Node.js 20.16 or later
- A Discord bot token from the Discord Developer Portal
- A server where the bot can be invited
- Optional: MongoDB if you want database-backed storage

On Linux, you may also need build tools:

```bash
# Ubuntu or Debian
sudo apt-get update
sudo apt-get install -y build-essential python3

# Fedora
sudo dnf groupinstall -y "Development Tools"
sudo dnf install -y python3

# Arch
sudo pacman -S base-devel python
```

## Installation

1. Clone the repository:

```bash
git clone <your-repository-url>
cd discordbotlast
```

2. Install dependencies:

```bash
npm install
```

> **npm 12+** blocks dependency install scripts by default. The packages this bot
> needs are already approved in `package.json` → `allowScripts`. If install still
> prints `install scripts blocked`, run `npm install-scripts approve --all` and then
> `npm rebuild` — without those scripts `better-sqlite3` has no native build and
> `ffmpeg-static`/`yt-dlp` never download their binaries (music and the database
> will fail at runtime).

3. Create or update the `.env` file in the project root.

## Required Environment Variables

At minimum, configure the following values:

```env
DISCORD_TOKEN=your_bot_token
CLIENT_ID=your_application_id
BOT_OWNER_ID=your_discord_user_id
```

## Optional Environment Variables

Public REST API support:

```env
PUBLIC_API_ENABLED=false
PUBLIC_API_HOST=127.0.0.1
PUBLIC_API_PORT=3001
```

MongoDB support:

```env
MONGODB_URI=
MONGODB_DBNAME=discord-bot
MONGODB_AUTOSYNC=true
MONGODB_AUTOSYNC_MODE=interval
MONGODB_AUTOSYNC_INTERVAL_MS=60000
MONGODB_SYNC_ON_STARTUP=true
MONGODB_SYNC_ON_SHUTDOWN=true
```

Auto update support:

```env
AUTO_UPDATE_ENABLED=true
AUTO_UPDATE_REF=main
AUTO_UPDATE_INTERVAL_SECONDS=900
AUTO_UPDATE_INITIAL_DELAY_SECONDS=45
AUTO_UPDATE_RESTART_DELAY_MS=2000
AUTO_UPDATE_BACKUP=true
AUTO_UPDATE_DELETE_MISSING=false
PYTHON_EXE=
GITHUB_TOKEN=
```

Auto-update is on by default. When enabled, the bot periodically checks GitHub for new commits and applies updates with `self updater/updater.py`, then exits. The commit SHA comes from GitHub's public Atom commit feed first, so the unauthenticated REST API limit does not stop updates; `GITHUB_TOKEN` is only a fallback for private repos or a feed outage. PM2/systemd/Docker restart it there; plain `start.bat`/`start.sh` gets a detached restart helper that waits for the old process to exit and starts the bot again. On Windows the helper launches `start.bat --bg` through PowerShell `Start-Process`, retries once if the new process exits or never writes `bot.pid`, and logs every attempt to `bot.log`/`bot.err.log`. If the helper still cannot start it, the foreground `start.bat` falls back to its own `:do_bg` path instead of leaving the bot down. No keypress or manual restart is needed. The foreground window prints the status and closes after 10 seconds; closing it earlier does not kill the background bot. Check it with `start.bat --status`.

Before installing, the updater snapshots the program files for rollback. The snapshot
skips `data/`, `node_modules/`, `logs/`, `.git/`, `*.log`, `*.lock` and `*.pid` so a
running bot's open files (WinError 32 on Windows) cannot abort the update; if a file
still cannot be copied it logs `Snapshot skipped` and continues without rollback.
Snapshots are deleted after the run.

For complete database guidance, see [`MONGODB.md`](MONGODB.md).

## Discord Application Setup

In the Discord Developer Portal:

1. Create or open your application
2. Open the **Bot** page
3. Copy the bot token into `DISCORD_TOKEN`
4. Enable these privileged intents:
   - Server Members Intent
   - Message Content Intent
5. Save the changes

Invite the bot using the `bot` and `applications.commands` scopes. Administrator permissions are the simplest option during setup.

## Starting the Bot

Use one of the following commands:

```bash
npm start
```

Linux or macOS helper script:

```bash
bash start.sh
```

For production uptime with auto-restart and auto-start after reboot:

```bash
bash start.sh --pm2-auto
```

If PM2 prints a `sudo` command during startup setup, run it once, then run:

```bash
pm2 save
```

Windows helper script:

```bash
start.bat
```

The Windows console title is `discordbotforlat`, with the build stamp appended. A GitHub Actions artifact ships `build-info.txt` (`<version>+<short sha>`); a source ZIP or git checkout has no artifact file, so `start.bat` falls back to the short git SHA, then the `package.json` version (`v2.0.2`), then `dev`. `start.bat --version` prints the stamp. After an auto-update the bot writes `build-info.txt` with the installed commit, so the next restart shows the real build.

After a self-update, the bot restarts through `start.bat --bg` (PowerShell
`Start-Process`), so the new process is not tied to the console. The window can
close without killing the bot; keep it open if you want to see the restart
result. Use `start.bat --status` to check the background PID, `start.bat --logs`
to follow the log, and `start.bat --stop` to stop a stuck instance before
starting again. If `bot.pid` and `.discord-bot.lock` are stale or missing,
`start.bat --stop`, the standalone updater and the self-restart helper find the
`node.exe` running this checkout by its command line and stop it (opt out with
`UPDATER_DISCOVER_BOT=0`). Updater-started launches also set `BOT_NO_PAUSE=1`
and `BOT_FORCE_RESTART=1`, so the launcher never waits for a keypress and stops
a discovered old bot instead of refusing; if a duplicate-instance error still
slips through, `start.bat --bg` stops the discovered process, clears the lock
and retries once.

## GitHub Builds

The `Build` workflow (`.github/workflows/build.yml`) runs the verification build and test suite, then packages a clean source zip:

- every push to `main` and every pull request uploads `discordbotforlat-<ref>-<sha>.zip` as a workflow artifact (kept for 14 days)
- pushing a `v*` tag also attaches that zip to the GitHub release
- the zip excludes `data/`, `tests/`, `coverage/` and `.github/`; `start.bat` / `start.sh` install dependencies on first run
- the zip contains `build-info.txt` (`<package version>+<short sha>`), which `start.bat` shows in the window title

Run it manually from the Actions tab with **Build → Run workflow**.

## First-Time Server Setup

Once the bot is online, a recommended setup sequence is:

1. Run `/setup` or `!setup`
2. Configure server behavior with `!config`
3. Open **Humble Bundle** in `/setup` (or run `/humblebundle alerts channel:#deals`) to pick the digest channel, bundle types and daily update hour
4. Enable moderation rules with `/automod`
5. Set a moderation log channel with `/modlog`
6. Test a few commands such as `/help`, `/play`, and `/balance`

## Humble Bundle Digest

`/humblebundle browse` lists every active bundle with each tier's price and every
game's MSRP. For an automatic channel feed, use `/humblebundle alerts
channel:#deals type:all` or `/setup` → **Humble Bundle**:

- new bundles are announced within 30 minutes
- once a day (default 09:00, bot local time) the bot creates or edits a compact
  digest with all active bundles, tier prices and game prices
- ended bundles are removed from the channel
- **Update digest now** in the setup panel forces an immediate refresh

## Dashboard and Public API

The web dashboard has been retired. Every panel is available in Discord: run `/dashboard` for settings, economy (balances, shop items, global board), safety actions, server builder, insights, community, live alerts, Minecraft server status and the owner panel.

To expose the public REST API, set `PUBLIC_API_ENABLED=true` and optionally `PUBLIC_API_HOST` / `PUBLIC_API_PORT` (default `127.0.0.1:3001`). API keys live in `data/apiKeys.json`; `GET /api/v1/docs` lists the endpoints.

## Verification Checklist

After startup, confirm the following:

- The bot logs in successfully
- Slash commands register without errors
- `/help` responds in Discord
- Configuration changes persist after a restart
- If using MongoDB, `/mongodb-sync status` reports the expected mode

## Common Problems

### Bot does not start

- Check the bot token in `.env`
- `Missing required environment variables: DISCORD_TOKEN` means `.env` still holds
  `your_bot_token_here` (or is empty). `start.bat` / `start.sh` validate the value
  and create `.env` from `.env.example` when the file is missing.
- Confirm Node.js version is recent enough
- Run `npm install` again if dependencies are missing
- On npm 12+, if music fails or the database errors at startup, check
  `npm install-scripts ls`; approve and rebuild as described in the install step

### Slash commands are missing

- Make sure the invite URL includes `applications.commands`
- If commands are global, allow time for Discord to propagate them
- Use `TEST_GUILD_ID` for faster updates during development

### Permission errors

- Confirm the bot has required server permissions
- Make sure the bot role is high enough to manage target roles or users

### Music issues

- Verify the bot can join and speak in the voice channel
- Check console output for playback or FFmpeg-related errors
- The voice channel status mirror needs **Set Voice Channel Status**; without it the bot
  logs `Music topic: missing Set Voice Channel Status` and keeps playing without updates
- Discord does not allow topics on voice channels; the under-name text is the voice status
  (max 500 characters), cleared when playback stops
- Voice status updates are coalesced and spaced (`MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS`,
  default 120, minimum 60); rapid skips show the latest track at the next allowed update

## Related Documentation

- [`README.md`](README.md) - project overview
- [`COMMANDS.md`](COMMANDS.md) - command reference
- [`GUIDE.md`](GUIDE.md) - feature and operations guide
- [`QUICK_REFERENCE.md`](QUICK_REFERENCE.md) - short-form cheat sheet

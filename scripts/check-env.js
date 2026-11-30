#!/usr/bin/env node
/**
 * Pre-flight check used by start.bat and start.sh.
 *
 * A missing .env used to be the only thing the launchers checked, so a .env
 * copied from .env.example (DISCORD_TOKEN=your_bot_token_here or empty) sailed
 * through and the bot died with "Missing required environment variables".
 *
 * exit 1 = cannot start (token missing); exit 0 = start, warnings are advisory.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const envPath = path.join(repo, '.env');
const examplePath = path.join(repo, '.env.example');

/** @param {string} text */
function parseEnv(text) {
  /** @type {Record<string,string>} */
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

if (!fs.existsSync(envPath)) {
  if (fs.existsSync(examplePath)) {
    fs.copyFileSync(examplePath, envPath);
    console.error('[env] .env was missing — created it from .env.example.');
  } else {
    console.error('[env] .env is missing and there is no .env.example to copy.');
    console.error(`[env] Create ${envPath} with DISCORD_TOKEN=<your bot token>.`);
    process.exit(1);
  }
  console.error(
    '[env] Open .env and replace DISCORD_TOKEN=your_bot_token_here with your bot token.'
  );
  console.error('[env] Discord Developer Portal → your app → Bot → Reset Token.');
  process.exit(1);
}

const fromFile = parseEnv(fs.readFileSync(envPath, 'utf8'));
const token = String(process.env.DISCORD_TOKEN || fromFile.DISCORD_TOKEN || '').trim();

if (!token || /^your_bot_token_here$/i.test(token) || token.includes('your_')) {
  console.error(`[env] DISCORD_TOKEN is not set in ${envPath}`);
  console.error('[env] Edit that file, set DISCORD_TOKEN=<your bot token>, and start again.');
  console.error('[env] Token: Discord Developer Portal → your app → Bot → Reset Token.');
  process.exit(1);
}

if (token.length < 50) {
  console.error(`[env] DISCORD_TOKEN in ${envPath} looks too short (${token.length} chars).`);
  console.error(
    '[env] Make sure you copied the Bot token, not the application ID or client secret.'
  );
  process.exit(1);
}

if (process.argv.includes('--env-only')) process.exit(0);

// ── dependency health ──────────────────────────────────────────────────────
// npm 12 blocks dependency install scripts unless the package is listed in
// package.json#allowScripts. When that happens better-sqlite3 is never built and
// ffmpeg-static/yt-dlp never download their binaries; the bot starts but music
// and the database fail later with confusing errors.
const problems = [];

try {
  require(path.join(repo, 'node_modules', 'better-sqlite3'));
} catch (error) {
  if (fs.existsSync(path.join(repo, 'node_modules', 'better-sqlite3'))) {
    problems.push(`better-sqlite3 is installed but its native build is missing (${error.message})`);
  }
}

const hasBin = (/** @type {string[]} */ candidates) =>
  candidates.some((candidate) => fs.existsSync(path.join(repo, 'node_modules', candidate)));

let ffmpegOk = hasBin(['ffmpeg-static/ffmpeg', 'ffmpeg-static/ffmpeg.exe']);
if (!ffmpegOk) {
  const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
  ffmpegOk = probe.status === 0;
}
if (!ffmpegOk) problems.push('no ffmpeg found (neither node_modules/ffmpeg-static nor PATH)');

const ytdlpOk =
  hasBin([
    '@distube/yt-dlp/bin/yt-dlp',
    '@distube/yt-dlp/bin/yt-dlp.exe',
    '@distube/yt-dlp/bin/yt-dlp.exe',
  ]) || fs.existsSync(path.join(repo, 'node_modules', '@distube', 'yt-dlp', 'bin', 'yt-dlp'));

if (!ytdlpOk) problems.push('no yt-dlp binary in node_modules/@distube/yt-dlp/bin');

if (problems.length) {
  console.warn('');
  console.warn('[env] ⚠️  Some dependencies are not fully installed:');
  for (const problem of problems) console.warn(`[env]    - ${problem}`);
  console.warn('[env] npm 12+ skips dependency install scripts unless they are approved.');
  console.warn('[env] Fix with:');
  console.warn('[env]    npm install-scripts approve --all');
  console.warn('[env]    npm rebuild');
  console.warn('');
}

process.exit(0);

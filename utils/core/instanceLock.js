'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Read Linux `/proc/<pid>/cmdline` as a single space-separated string.
 * Returns `null` when `/proc` is unavailable (Windows/macOS or a hidden entry)
 * and an empty string for kernel threads.
 *
 * @param {number} pid
 * @returns {string | null}
 */
function readProcCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
  } catch {
    return null;
  }
}

/** @param {string | undefined} argv */
function isNodeBinary(argv) {
  const base = path.basename(String(argv || '')).toLowerCase();
  return base === 'node' || base === 'nodejs' || base === 'node.exe';
}

/**
 * Decide whether `pid` really is a Node process running this checkout.
 *
 * A stale `.discord-bot.lock` outlives a reboot, and after a reboot its PID is
 * often reassigned to an unrelated (root-owned or kernel) process. `process.kill(pid, 0)`
 * then throws `EPERM`, which the old check read as "the bot is still alive" and the
 * bot refused to start forever (systemd restart loop). Verify the command line
 * instead of trusting the PID: only node + this checkout counts as the bot.
 * Without `/proc` the PID check is the best we can do and old behaviour is kept.
 *
 * @param {number} pid
 * @param {string} [rootDir]
 * @returns {boolean}
 */
function isBotProcess(pid, rootDir) {
  const cmdline = readProcCmdline(pid);
  if (cmdline === null) return true;
  if (!cmdline) return false; // kernel thread: empty command line

  const argv = cmdline.split(' ');
  if (!isNodeBinary(argv[0])) return false;

  const resolvedRoot = path.resolve(rootDir || process.cwd());
  if (cmdline.includes(resolvedRoot)) return true;

  try {
    return fs.realpathSync(`/proc/${pid}/cwd`) === fs.realpathSync(resolvedRoot);
  } catch {
    // cwd is unreadable (other uid) — a relative `node index.js` is still the bot's shape.
    return argv.some((arg) => path.basename(arg) === 'index.js');
  }
}

/**
 * @param {number} pid
 * @param {string} [rootDir]
 * @returns {boolean}
 */
function isPidRunning(pid, rootDir) {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  let exists;
  try {
    process.kill(pid, 0);
    exists = true;
  } catch (error) {
    exists = error?.code === 'EPERM'; // exists, owned by another user
  }
  if (!exists) return false;

  return isBotProcess(pid, rootDir);
}

module.exports = { readProcCmdline, isBotProcess, isPidRunning };

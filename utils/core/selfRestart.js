'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * Detached helper: waits for the current bot PID to disappear, then starts a
 * fresh copy of the same Node entrypoint. Runs outside the bot's process group
 * so exiting the bot (or killing it) cannot take the helper down with it.
 */
const RESTART_HELPER_SOURCE = `
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const [pidArg, cwd, execArgvJson, argvJson] = process.argv.slice(1);
const pid = Number(pidArg);

const isAlive = (value) => {
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
};

const launch = () => {
  let outFd = 'ignore';
  let errFd = 'ignore';

  try {
    outFd = fs.openSync(path.join(cwd, 'bot.log'), 'a');
    errFd = fs.openSync(path.join(cwd, 'bot.err.log'), 'a');
  } catch {
    outFd = 'ignore';
    errFd = 'ignore';
  }

  const child = spawn(
    process.execPath,
    [...JSON.parse(execArgvJson), ...JSON.parse(argvJson)],
    {
      cwd,
      detached: true,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    }
  );

  child.on('error', (error) => {
    try {
      fs.appendFileSync(path.join(cwd, 'bot.err.log'), 'Self-restart failed: ' + error.message + '\\n');
    } catch {
      // Nothing else to do; the old process is already gone.
    }
  });

  if (typeof outFd === 'number') fs.closeSync(outFd);
  if (typeof errFd === 'number') fs.closeSync(errFd);

  try {
    if (child.pid) fs.writeFileSync(path.join(cwd, 'bot.pid'), String(child.pid));
  } catch {
    // start.sh --stop can still fall back to the .discord-bot.lock file.
  }

  child.unref();
};

const waitForExit = () => {
  if (isAlive(pid)) {
    setTimeout(waitForExit, 500);
    return;
  }
  launch();
};

waitForExit();
`;

/**
 * A process manager already owns the restart; spawning another copy would
 * either duplicate the bot (blocked by the instance lock) or fight it.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function isSupervisedProcess(env = process.env) {
  if (env.pm_id || env.PM2_HOME) return true;
  if (env.INVOCATION_ID) return true; // systemd service
  if (env.KUBERNETES_SERVICE_HOST) return true;
  if (env.DOCKER_CONTAINER) return true;
  try {
    if (fs.existsSync('/.dockerenv')) return true;
  } catch {
    // Ignore filesystem errors.
  }
  return false;
}

/**
 * Restart after a successful self-update.
 *
 * Under PM2/systemd/Docker we exit and let the supervisor restart the bot.
 * Everywhere else a detached helper waits for this PID to exit and then starts
 * the same Node command again (logging to bot.log / bot.err.log and refreshing
 * bot.pid for the launchers' --stop path).
 *
 * @param {{ rootDir: string, delayMs?: number, logger?: { log: Function } }} options
 * @returns {'supervised' | 'scheduled'}
 */
function scheduleSelfRestart({ rootDir, delayMs = 2000, logger = console }) {
  if (isSupervisedProcess()) {
    logger.log('Self-restart: process supervisor detected; exiting so it can restart the bot.');
    setTimeout(() => process.exit(0), delayMs);
    return 'supervised';
  }

  const helper = spawn(
    process.execPath,
    [
      '-e',
      RESTART_HELPER_SOURCE,
      String(process.pid),
      rootDir,
      JSON.stringify(process.execArgv || []),
      JSON.stringify(process.argv.slice(1)),
    ],
    {
      cwd: rootDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }
  );

  helper.on('error', (error) => {
    logger.log(`Self-restart: helper could not start (${error.message}).`);
  });
  helper.unref();

  logger.log(
    `Self-restart: helper ${helper.pid || '(unknown pid)'} scheduled; restarting in ${delayMs}ms.`
  );
  setTimeout(() => process.exit(0), delayMs);
  return 'scheduled';
}

module.exports = {
  RESTART_HELPER_SOURCE,
  isSupervisedProcess,
  scheduleSelfRestart,
};

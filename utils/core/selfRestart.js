'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const RESTART_MARKER = '.self-restart';

/**
 * Detached helper: waits for the current bot PID to disappear, then starts a
 * fresh copy of the same Node entrypoint. Runs outside the bot's process group
 * so exiting the bot (or killing it) cannot take the helper down with it.
 */
const RESTART_HELPER_SOURCE = `
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [pidArg, cwd, execArgvJson, argvJson] = process.argv.slice(1);
const pid = Number(pidArg);
const markerPath = path.join(cwd, '.self-restart');
const logPath = path.join(cwd, 'bot.log');
const errPath = path.join(cwd, 'bot.err.log');
const MAX_WAIT_MS = 30000;

const appendLog = (line) => {
  try {
    fs.appendFileSync(logPath, '[self-restart] ' + line + '\\n');
  } catch {
    // Logging is best-effort.
  }
};

const appendErr = (line) => {
  try {
    fs.appendFileSync(errPath, '[self-restart] ' + line + '\\n');
  } catch {
    // Logging is best-effort.
  }
};

const removeIfExists = (file) => {
  try {
    fs.unlinkSync(file);
  } catch {
    // Missing files are fine.
  }
};

const removeStalePidFile = (file, expectedPid) => {
  const filePid = readPidFile(file);
  if (filePid === expectedPid) removeIfExists(file);
};

const readPidFile = (file) => {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    return Number(parsed && typeof parsed === 'object' ? parsed.pid : parsed) || null;
  } catch {
    return null;
  }
};

const readProcCmdline = (value) => {
  try {
    return fs.readFileSync('/proc/' + value + '/cmdline', 'utf8').replace(/\\0+/g, ' ').trim();
  } catch {
    return null;
  }
};

// A stale lock PID can be reused after a reboot by a root/kernel process
// (EPERM); only a node process for this checkout counts as the bot.
const isBotProcess = (value) => {
  const cmdline = readProcCmdline(value);
  if (cmdline === null) return true;
  if (!cmdline) return false;
  const argv = cmdline.split(' ');
  const base = String(argv[0] || '')
    .split('/')
    .pop()
    .split('\\\\')
    .pop()
    .toLowerCase();
  if (base !== 'node' && base !== 'nodejs' && base !== 'node.exe') return false;
  if (cmdline.includes(cwd)) return true;
  try {
    return fs.realpathSync('/proc/' + value + '/cwd') === fs.realpathSync(cwd);
  } catch {
    return argv.some((arg) => String(arg).split('/').pop() === 'index.js');
  }
};

const isAlive = (value) => {
  if (!Number.isInteger(value) || value <= 0) return false;
  let exists;
  try {
    process.kill(value, 0);
    exists = true;
  } catch (error) {
    exists = Boolean(error && error.code === 'EPERM');
  }
  if (!exists) return false;
  return isBotProcess(value);
};

// Windows keeps a dead PID visible after a crash, and a reused PID can make
// the old bot look alive forever. Match the actual node.exe command line
// against this checkout instead of trusting the PID alone.
const findBotPids = () => {
  try {
    if (process.platform === 'win32') {
      const script = path.join(cwd, 'scripts', 'find-bot-pids.ps1');
      if (fs.existsSync(script)) {
        const out = execFileSync(
          'powershell',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-BotDir', cwd],
          { encoding: 'utf8', windowsHide: true, timeout: 15000 }
        );
        return String(out)
          .split(/\\s+/)
          .map(Number)
          .filter((value) => Number.isInteger(value) && value > 0);
      }
    } else {
      const out = execFileSync('ps', ['-eo', 'pid=,args='], {
        encoding: 'utf8',
        timeout: 5000,
      });
      return String(out)
        .split('\\n')
        .map((line) => {
          const match = line.trim().match(/^(\\d+)\\s+(.*)$/);
          return match ? [Number(match[1]), match[2]] : null;
        })
        .filter((entry) => {
          if (!entry) return false;
          const executable = entry[1].trim().split(/\\s+/)[0].toLowerCase();
          const isNode =
            executable === 'node' ||
            executable.endsWith('/node') ||
            executable.endsWith('/nodejs');
          return (
            isNode &&
            (entry[1].includes(cwd) || entry[1].includes('index.js'))
          );
        })
        .map((entry) => entry[0]);
    }
  } catch (error) {
    appendErr('could not discover the bot process: ' + error.message);
  }
  return [];
};

const killLeftoverBots = () => {
  const pids = findBotPids().filter((value) => value !== process.pid);
  for (const value of pids) {
    appendErr('stopping leftover bot process (PID ' + value + ').');
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(value), '/T', '/F'], {
          windowsHide: true,
        });
      } else {
        process.kill(value, 'SIGKILL');
      }
    } catch (error) {
      appendErr('could not stop PID ' + value + ': ' + error.message);
    }
  }
  return pids;
};

const launch = (confirmedDead) => {
  // The old process is gone. A stale lock/pid from it would make the new bot
  // exit with "Another bot instance is already running" (PID reuse on Windows).
  if (confirmedDead) {
    const lockPath = path.join(cwd, '.discord-bot.lock');
    const lockPid = readPidFile(lockPath);
    if (lockPid && lockPid !== pid && isAlive(lockPid)) {
      appendErr('another bot instance is already running (PID ' + lockPid + '); not starting.');
      removeIfExists(markerPath);
      return;
    }
    removeStalePidFile(lockPath, pid);
    removeIfExists(path.join(cwd, 'bot.pid'));
  }

  // On Windows, a node child spawned with detached:true can still share the
  // console/job of the exiting start.bat. Use the launcher's tested --bg path
  // (PowerShell Start-Process) so closing the console cannot kill the new bot.
  const startBatPath = path.join(cwd, 'start.bat');
  if (process.platform === 'win32' && fs.existsSync(startBatPath)) {
    const retryOrFinish = (attempt, deadPid) => {
      if (deadPid) {
        removeStalePidFile(path.join(cwd, 'bot.pid'), deadPid);
        removeStalePidFile(path.join(cwd, '.discord-bot.lock'), deadPid);
      }
      if (attempt >= 2) {
        appendErr('start.bat --bg failed after ' + attempt + ' attempts; giving up.');
        removeIfExists(markerPath);
        return;
      }
      appendErr('retrying start.bat --bg (attempt ' + (attempt + 1) + ').');
      setTimeout(() => startViaLauncher(attempt + 1), 3000);
    };

    const startViaLauncher = (attempt) => {
      let launcher;
      try {
        launcher = spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start.bat', '--bg'], {
          cwd,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            BOT_NO_PAUSE: '1',
            BOT_FORCE_RESTART: '1',
          },
        });
      } catch (error) {
        appendErr('could not run start.bat --bg: ' + error.message);
        retryOrFinish(attempt, null);
        return;
      }

      launcher.on('error', (error) => {
        appendErr('could not run start.bat --bg: ' + error.message);
      });
      launcher.unref();
      appendLog('launcher start.bat --bg spawned (attempt ' + attempt + ').');

      const launchedAt = Date.now();
      const checkLaunched = () => {
        const newPid = readPidFile(path.join(cwd, 'bot.pid'));
        if (newPid) {
          appendLog('new bot launched (PID ' + newPid + ').');
          setTimeout(() => {
            if (isAlive(newPid)) {
              appendLog('new bot is running (PID ' + newPid + ').');
              removeIfExists(markerPath);
            } else {
              appendErr('new bot exited immediately (PID ' + newPid + ').');
              retryOrFinish(attempt, newPid);
            }
          }, 10000);
          return;
        }
        if (Date.now() - launchedAt < 30000) {
          setTimeout(checkLaunched, 500);
          return;
        }
        appendErr('start.bat --bg did not write bot.pid within 30s.');
        retryOrFinish(attempt, null);
      };
      setTimeout(checkLaunched, 500);
    };

    startViaLauncher(1);
    return;
  }

  let outFd = 'ignore';
  let errFd = 'ignore';

  try {
    outFd = fs.openSync(logPath, 'a');
    errFd = fs.openSync(errPath, 'a');
  } catch {
    outFd = 'ignore';
    errFd = 'ignore';
  }

  let child;
  try {
    child = spawn(
      process.execPath,
      [...JSON.parse(execArgvJson), ...JSON.parse(argvJson)],
      {
        cwd,
        detached: true,
        stdio: ['ignore', outFd, errFd],
        windowsHide: true,
      }
    );
  } catch (error) {
    appendErr('could not start the new bot: ' + error.message);
    return;
  }

  child.on('error', (error) => {
    appendErr('could not start the new bot: ' + error.message);
  });

  if (typeof outFd === 'number') fs.closeSync(outFd);
  if (typeof errFd === 'number') fs.closeSync(errFd);

  if (child.pid) {
    try {
      fs.writeFileSync(path.join(cwd, 'bot.pid'), String(child.pid));
    } catch {
      // start.sh --stop can still fall back to the .discord-bot.lock file.
    }
    appendLog('new bot launched (PID ' + child.pid + ').');
  } else {
    appendErr('new bot did not return a PID.');
  }

  child.unref();

  // Keep the helper alive briefly so an immediate crash is visible, then clear
  // the console marker. start.bat reads the marker right after the old exit.
  setTimeout(() => {
    if (child.exitCode !== null) {
      appendErr('new bot exited immediately with code ' + child.exitCode + '.');
    } else {
      appendLog('new bot is running (PID ' + child.pid + ').');
    }
    removeIfExists(markerPath);
  }, 3000);
};

const startedAt = Date.now();
const waitForExit = () => {
  if (isAlive(pid)) {
    if (Date.now() - startedAt >= MAX_WAIT_MS) {
      const lockPid = readPidFile(path.join(cwd, '.discord-bot.lock'));
      if (!lockPid) {
        const killed = killLeftoverBots();
        appendErr(
          'old PID ' +
            pid +
            ' still reports alive after 30s, but the lock is gone; stopped ' +
            killed.length +
            ' leftover bot process(es); starting anyway.'
        );
        launch(true);
        return;
      }
      if (lockPid === pid) {
        // Windows can keep a dead PID visible (PID reuse/EPERM). The lock still
        // names the old bot, so clear that stale lock, stop any process that is
        // actually running this checkout, and recover instead of leaving the
        // bot down until someone restarts the VM.
        appendErr(
          'old PID ' +
            pid +
            ' still reports alive after 30s; clearing its stale lock, stopping leftover bot process(es) and starting anyway.'
        );
        removeStalePidFile(path.join(cwd, '.discord-bot.lock'), pid);
        killLeftoverBots();
        launch(true);
        return;
      }
      appendErr('another bot instance is already running (PID ' + lockPid + '); not starting.');
      removeIfExists(markerPath);
      return;
    }
    setTimeout(waitForExit, 500);
    return;
  }
  launch(true);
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
 * A foreground `start.bat` (BOT_FOREGROUND=1) writes `.self-restart` and exits;
 * the launcher runs the bot again in the same visible console. Everywhere else
 * a detached helper waits for this PID to exit and then starts the same Node
 * command again (logging to bot.log / bot.err.log and refreshing bot.pid for
 * the launchers' --stop path).
 *
 * A foreground start.bat gets a `.self-restart` marker so it can restart in
 * place instead of pausing at "Press any key" while the bot is restarting.
 *
 * @param {{ rootDir: string, delayMs?: number, logger?: { log: Function } }} options
 * @returns {'supervised' | 'foreground' | 'scheduled' | 'failed'}
 */
function scheduleSelfRestart({ rootDir, delayMs = 2000, logger = console }) {
  if (isSupervisedProcess()) {
    logger.log('Self-restart: process supervisor detected; exiting so it can restart the bot.');
    setTimeout(() => process.exit(0), delayMs);
    return 'supervised';
  }

  const foreground = process.env.BOT_FOREGROUND === '1';

  if (foreground || process.stdout.isTTY) {
    try {
      fs.writeFileSync(
        path.join(rootDir, RESTART_MARKER),
        JSON.stringify({ oldPid: process.pid, requestedAt: new Date().toISOString() })
      );
    } catch {
      // The restart still works; start.bat just falls back to its pause path.
    }
  }

  if (foreground) {
    logger.log(
      'Self-restart: foreground launcher detected; exiting so start.bat can restart the bot in this window.'
    );
    setTimeout(() => process.exit(0), delayMs);
    return 'foreground';
  }

  let helper;
  try {
    helper = spawn(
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
  } catch (error) {
    logger.log(`Self-restart: helper could not start (${error.message}).`);
    setTimeout(() => process.exit(0), delayMs);
    return 'failed';
  }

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
  RESTART_MARKER,
  isSupervisedProcess,
  scheduleSelfRestart,
};

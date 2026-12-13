/**
 * Launcher regressions: the bot must start even when a ZIP download is missing
 * scripts/check-env.js, but a missing index.js is fatal and must say so.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
    failed += 1;
  }
}

console.log('\n=== Launchers ===');

const startBat = fs.readFileSync(path.join(__dirname, '..', 'start.bat'), 'utf8');
const startSh = fs.readFileSync(path.join(__dirname, '..', 'start.sh'), 'utf8');

test('start.bat restores a missing scripts/check-env.js before giving up', () => {
  assert.ok(
    startBat.includes('if not exist "scripts\\check-env.js"'),
    'missing check-env is not guarded'
  );
  assert.ok(startBat.includes('Invoke-WebRequest'), 'no self-heal download attempt');
  assert.ok(startBat.includes('skipping environment validation'), 'no warning fallback');
});

test('start.bat refuses to run an incomplete checkout with a clear message', () => {
  assert.ok(startBat.includes('if not exist "index.js"'), 'index.js is not preflighted');
  assert.ok(startBat.includes('not a complete bot checkout'), 'no readable error message');
  assert.ok(startBat.includes('\r\n'), 'batch file lost its CRLF line endings');
});

test('start.bat restarts in the same foreground console after an update', () => {
  assert.ok(startBat.includes('set "BOT_FOREGROUND=1"'), 'foreground flag is not set');
  assert.ok(startBat.includes(':foreground_run'), 'no foreground restart loop');
  assert.ok(startBat.includes('if exist ".self-restart"'), 'self-restart marker is not checked');
  assert.ok(startBat.includes('restarting the bot in this window'), 'no in-place restart message');
  assert.ok(startBat.includes('Update restart failed'), 'no restart failure message');
  assert.ok(startBat.includes('goto :foreground_run'), 'does not restart in the same window');
  assert.ok(startBat.includes('goto :do_foreground'), '--restart does not use the foreground path');
  assert.ok(startBat.includes('BOT_NO_PAUSE'), 'non-interactive pause guard missing');
  assert.ok(startBat.includes('--status'), 'no status action');
});

test('the self-restart helper stays in the console in foreground mode', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'utils', 'core', 'selfRestart.js'),
    'utf8'
  );
  assert.ok(source.includes("process.env.BOT_FOREGROUND === '1'"), 'foreground env is not read');
  assert.ok(source.includes("return 'foreground'"), 'no foreground restart mode');
  assert.ok(source.includes('restart the bot in this window'), 'no foreground restart log message');
});

test('foreground self-restart writes the marker and exits for the launcher', () => {
  if (fs.existsSync('/.dockerenv')) return;

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-fg-restart-'));
  const selfRestartPath = path.join(__dirname, '..', 'utils', 'core', 'selfRestart.js');
  const script = `
    const { scheduleSelfRestart } = require(${JSON.stringify(selfRestartPath)});
    const result = scheduleSelfRestart({
      rootDir: ${JSON.stringify(temp)},
      delayMs: 50,
      logger: { log() {} },
    });
    process.stdout.write(result);
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      BOT_FOREGROUND: '1',
      PM2_HOME: '',
      pm_id: '',
      INVOCATION_ID: '',
      KUBERNETES_SERVICE_HOST: '',
      DOCKER_CONTAINER: '',
    },
    encoding: 'utf8',
  });

  try {
    assert.strictEqual(child.status, 0, child.stderr);
    assert.strictEqual(child.stdout.trim(), 'foreground');
    assert.ok(
      fs.existsSync(path.join(temp, '.self-restart')),
      'foreground restart did not write the marker'
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('start.bat shows a build stamp even without the artifact file', () => {
  assert.ok(startBat.includes('if exist "build-info.txt"'), 'artifact build-info is not read');
  assert.ok(startBat.includes('git rev-parse --short HEAD'), 'no git fallback');
  assert.ok(startBat.includes('package.json'), 'no package-version fallback');
  assert.ok(startBat.includes('BUILD_ID=dev'), 'no final build fallback');
  assert.ok(startBat.includes('--version'), 'no version action');
  assert.ok(
    !startBat.includes('set "BOT_TITLE=discordbotforlat "'),
    'title still falls back to an empty build'
  );
});

test('self-restart helper clears stale locks and reports its result', () => {
  const { RESTART_HELPER_SOURCE, RESTART_MARKER } = require('../utils/core/selfRestart');
  assert.strictEqual(RESTART_MARKER, '.self-restart');
  for (const needle of [
    'MAX_WAIT_MS',
    'removeStalePidFile',
    '.discord-bot.lock',
    'start.bat --bg',
    'BOT_NO_PAUSE',
    'launcher start.bat --bg spawned',
    'retrying start.bat --bg',
    'failed after',
    'clearing its stale lock',
    'new bot launched',
    'new bot is running',
    'new bot exited immediately',
  ]) {
    assert.ok(RESTART_HELPER_SOURCE.includes(needle), `helper is missing ${needle}`);
  }
});

test('the updater and launchers discover a running bot without a PID file', () => {
  const ps1 = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'find-bot-pids.ps1'), 'utf8');
  assert.ok(ps1.includes('Get-CimInstance Win32_Process'), 'PS helper has no process query');
  assert.ok(ps1.includes('index\\.js'), 'PS helper has no entrypoint fallback');
  assert.ok(ps1.includes('ProcessId'), 'PS helper does not print PIDs');

  assert.ok(startBat.includes('find-bot-pids.ps1'), 'start.bat does not use process discovery');
  assert.ok(startBat.includes(':discover_stop'), 'start.bat has no discovery stop path');
  assert.ok(startBat.includes('taskkill /PID %%P'), 'start.bat does not taskkill discovered PIDs');
  assert.ok(
    startBat.includes('BOT_FORCE_RESTART'),
    'start.bat has no unattended force-restart flag'
  );
  assert.ok(
    startBat.includes('Another bot instance is already running'),
    'start.bat does not retry after a duplicate-instance exit'
  );
  assert.ok(startBat.includes('BG_RETRY'), 'start.bat has no retry guard');

  const { RESTART_HELPER_SOURCE } = require('../utils/core/selfRestart');
  assert.ok(RESTART_HELPER_SOURCE.includes('findBotPids'), 'helper has no process discovery');
  assert.ok(RESTART_HELPER_SOURCE.includes('killLeftoverBots'), 'helper does not kill leftovers');
  assert.ok(RESTART_HELPER_SOURCE.includes('taskkill'), 'helper does not taskkill on Windows');
  assert.ok(
    RESTART_HELPER_SOURCE.includes('BOT_FORCE_RESTART'),
    'helper does not force the launcher to replace the old bot'
  );

  const updaterPy = fs.readFileSync(
    path.join(__dirname, '..', 'self updater', 'updater.py'),
    'utf8'
  );
  assert.ok(updaterPy.includes('_find_bot_pids'), 'updater has no process discovery');
  assert.ok(updaterPy.includes('UPDATER_DISCOVER_BOT'), 'updater has no discovery opt-out');
  assert.ok(updaterPy.includes('taskkill'), 'updater does not taskkill on Windows');
  assert.ok(updaterPy.includes('_start_env'), 'updater has no unattended start environment');
  assert.ok(
    updaterPy.includes('BOT_FORCE_RESTART'),
    'updater does not force the launcher to replace the old bot'
  );
});

test('start.sh mirrors the check-env guard and index.js preflight', () => {
  assert.ok(startSh.includes('if [ -f scripts/check-env.js ]'), 'missing check-env is not guarded');
  assert.ok(startSh.includes('if [ ! -f index.js ]'), 'index.js is not preflighted');
  assert.ok(startSh.includes('skipping environment validation'), 'no warning fallback');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);

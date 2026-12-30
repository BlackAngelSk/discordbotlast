/**
 * Single-instance lock: a stale `.discord-bot.lock` from before a reboot can have
 * its PID reassigned to an unrelated root/kernel process. `process.kill(pid, 0)`
 * then throws EPERM, and the old check read that as "the bot is still alive" —
 * the bot refused to boot forever (restart loop) while nothing was running.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { isPidRunning, readProcCmdline } = require('../utils/core/instanceLock');
const { RESTART_HELPER_SOURCE } = require('../utils/core/selfRestart');

const repoRoot = path.join(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
    failed += 1;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stop(child) {
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
}

console.log('\n=== Instance lock ===');

(async () => {
  await test('a node process running this checkout counts as the bot', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    try {
      await sleep(300);
      assert.strictEqual(isPidRunning(child.pid, repoRoot), true);
    } finally {
      stop(child);
    }
  });

  await test('a live non-node process with the lock PID does not block boot', async () => {
    const child = spawn('sleep', ['30'], { cwd: repoRoot, stdio: 'ignore' });
    try {
      await sleep(200);
      // Sanity: the PID really exists (this is the PID-reuse case, not a dead PID).
      process.kill(child.pid, 0);
      assert.strictEqual(isPidRunning(child.pid, repoRoot), false);
    } finally {
      stop(child);
    }
  });

  await test('another node app (different cwd) is not this bot', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-lock-'));
    const script = path.join(temp, 'other-app.js');
    fs.writeFileSync(script, 'setTimeout(() => {}, 30000);');
    const child = spawn(process.execPath, [script], { cwd: temp, stdio: 'ignore' });
    try {
      await sleep(300);
      assert.strictEqual(isPidRunning(child.pid, repoRoot), false);
      assert.strictEqual(isPidRunning(child.pid, temp), true);
    } finally {
      stop(child);
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  await test('a dead PID is not treated as running', async () => {
    assert.strictEqual(isPidRunning(999999, repoRoot), false);
    assert.strictEqual(isPidRunning(0, repoRoot), false);
    assert.strictEqual(isPidRunning(-1, repoRoot), false);
  });

  await test('a root-owned kernel thread PID (the reboot collision) does not block boot', async () => {
    if (!fs.existsSync('/proc')) return; // non-Linux: no /proc to verify

    const candidates = fs
      .readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number);
    let collisionPid = null;
    for (const pid of candidates) {
      if (pid === process.pid) continue;
      if (readProcCmdline(pid) !== '') continue; // kernel threads have an empty cmdline
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === 'EPERM') {
          collisionPid = pid;
          break;
        }
      }
    }
    if (collisionPid === null) return; // no EPERM-visible kernel thread on this host

    // The old EPERM check returned true here and kept the bot from starting.
    assert.strictEqual(isPidRunning(collisionPid, repoRoot), false);
  });

  await test('index.js and the self-restart helper verify the process, not just the PID', () => {
    const indexSource = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    assert.ok(
      indexSource.includes("require('./utils/core/instanceLock')"),
      'index.js does not use instanceLock'
    );
    assert.ok(
      !indexSource.includes("error?.code === 'EPERM'"),
      'index.js still trusts EPERM as alive'
    );

    assert.ok(
      RESTART_HELPER_SOURCE.includes('isBotProcess'),
      'helper does not verify the lock PID'
    );
    assert.ok(RESTART_HELPER_SOURCE.includes('/proc/'), 'helper has no /proc identity check');
    assert.ok(
      !RESTART_HELPER_SOURCE.includes("return Boolean(error && error.code === 'EPERM')"),
      'helper still trusts EPERM as alive'
    );
    // A broken template escape would leave the helper unparseable — check it with node.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-helper-check-'));
    try {
      const helperFile = path.join(temp, 'helper.js');
      fs.writeFileSync(helperFile, RESTART_HELPER_SOURCE);
      const check = spawnSync(process.execPath, ['--check', helperFile], { encoding: 'utf8' });
      assert.strictEqual(check.status, 0, check.stderr);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();

/**
 * Auto-update manager: enablement, interpreter resolution, and the state
 * transitions around checkNow(). No network, no updater process, no restart.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const STATE_FILE = path.join(os.tmpdir(), `auto-update-state-${process.pid}.json`);
process.env.AUTO_UPDATE_STATE_FILE = STATE_FILE;

const manager = require('../utils/core/autoUpdateManager');
const { isSupervisedProcess } = require('../utils/core/selfRestart');

let passed = 0;
let failed = 0;
const pending = [];

function test(name, fn) {
  const run = Promise.resolve()
    .then(() => fn())
    .then(
      () => {
        passed += 1;
        console.log(`  ✅ ${name}`);
      },
      (error) => {
        failed += 1;
        console.log(`  ❌ ${name}`);
        console.log(`     ${error.message}`);
      }
    );
  pending.push(run);
  return run;
}

async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function stubCommon({ remoteSha, appliedSha, updaterResult }) {
  let writtenState = null;
  let restarted = false;
  let updaterCalled = false;

  manager.fetchRemoteSha = async () => remoteSha;
  manager.readState = async () => ({ lastAppliedSha: appliedSha });
  manager.getLocalHeadSha = () => '';
  manager.compareLocalToRemote = () => ({ relation: 'behind', localSha: '' });
  manager.writeState = async (state) => {
    writtenState = state;
  };
  manager.writeBuildStamp = async () => 'test';
  manager.runUpdater = async () => {
    updaterCalled = true;
    return updaterResult;
  };
  manager.scheduleRestart = () => {
    restarted = true;
    return 'scheduled';
  };

  return {
    getWritten: () => writtenState,
    wasRestarted: () => restarted,
    wasUpdaterCalled: () => updaterCalled,
  };
}

(async () => {
  console.log('\n=== Auto updater ===');

  await test('is enabled by default and honours an explicit false', async () => {
    await withEnv('AUTO_UPDATE_ENABLED', undefined, () => {
      assert.strictEqual(manager.isEnabled(), true);
    });
    await withEnv('AUTO_UPDATE_ENABLED', 'false', () => {
      assert.strictEqual(manager.isEnabled(), false);
    });
    await withEnv('AUTO_UPDATE_ENABLED', 'true', () => {
      assert.strictEqual(manager.isEnabled(), true);
    });
  });

  await test('checks are skipped when auto-update is off (unless forced)', async () => {
    await withEnv('AUTO_UPDATE_ENABLED', 'false', async () => {
      const result = await manager.checkNow('test');
      assert.strictEqual(result.status, 'disabled');
    });
  });

  await test('accepts a runnable explicit PYTHON_EXE', async () => {
    await withEnv('PYTHON_EXE', process.execPath, () => {
      assert.strictEqual(manager.resolvePythonExecutable(), process.execPath);
    });
  });

  await test('falls back when PYTHON_EXE points at a missing interpreter', async () => {
    await withEnv('PYTHON_EXE', 'definitely-not-a-real-python', () => {
      const exe = manager.resolvePythonExecutable();
      assert.notStrictEqual(exe, 'definitely-not-a-real-python');
      const probe = spawnSync(exe, ['--version'], { stdio: 'ignore' });
      assert.strictEqual(probe.status, 0, `${exe} is not runnable`);
    });
  });

  await test('auto-detects a Python interpreter that actually runs', async () => {
    await withEnv('PYTHON_EXE', '', () => {
      const exe = manager.resolvePythonExecutable();
      const probe = spawnSync(exe, ['--version'], { stdio: 'ignore' });
      assert.strictEqual(probe.status, 0, `${exe} is not runnable`);
    });
  });

  await test('ignores the .env.example GITHUB_TOKEN placeholder', () => {
    assert.strictEqual(manager.sanitizeGithubToken('optional_but_recommended'), '');
    assert.strictEqual(manager.sanitizeGithubToken('your_token_here'), '');
    assert.strictEqual(manager.sanitizeGithubToken('ghp_realLookingToken'), 'ghp_realLookingToken');
  });

  await test('parses the newest sha from the public commit feed', () => {
    const sha = 'a'.repeat(40);
    const xml = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id><link href="https://github.com/o/r/commit/${sha}"/></entry></feed>`;

    assert.strictEqual(manager.parseCommitFeed(xml), sha);
    assert.strictEqual(manager.parseCommitFeed('<feed></feed>'), null);
  });

  await test('uses the commit feed before the rate-limited API', async () => {
    const feedSha = 'b'.repeat(40);
    const originalFeed = manager.fetchRemoteShaFromFeed;
    const originalApi = manager.fetchRemoteShaFromApi;
    let apiCalled = false;

    manager.fetchRemoteShaFromFeed = async () => feedSha;
    manager.fetchRemoteShaFromApi = async () => {
      apiCalled = true;
      return 'c'.repeat(40);
    };

    try {
      assert.strictEqual(await manager.fetchRemoteSha('main'), feedSha);
      assert.strictEqual(apiCalled, false, 'the API should not be needed');
    } finally {
      manager.fetchRemoteShaFromFeed = originalFeed;
      manager.fetchRemoteShaFromApi = originalApi;
    }
  });

  await test('falls back to the GitHub API when the commit feed fails', async () => {
    const apiSha = 'd'.repeat(40);
    const originalFeed = manager.fetchRemoteShaFromFeed;
    const originalApi = manager.fetchRemoteShaFromApi;

    manager.fetchRemoteShaFromFeed = async () => {
      throw new Error('feed unavailable');
    };
    manager.fetchRemoteShaFromApi = async () => apiSha;

    try {
      assert.strictEqual(await manager.fetchRemoteSha('main'), apiSha);
    } finally {
      manager.fetchRemoteShaFromFeed = originalFeed;
      manager.fetchRemoteShaFromApi = originalApi;
    }
  });

  await test('a new commit installs the update, records it and restarts', async () => {
    const remoteSha = 'b'.repeat(40);
    const appliedSha = 'a'.repeat(40);
    const stubs = stubCommon({
      remoteSha,
      appliedSha,
      updaterResult: { success: true, exitCode: 0, stdout: 'added=1', stderr: '' },
    });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'updated');
    assert.strictEqual(result.previousSha, appliedSha);
    assert.strictEqual(result.latestSha, remoteSha);
    assert.strictEqual(result.restartMode, 'scheduled');
    assert.strictEqual(stubs.wasUpdaterCalled(), true);
    assert.strictEqual(stubs.wasRestarted(), true);

    const state = stubs.getWritten();
    assert.strictEqual(state.lastAppliedSha, remoteSha);
    assert.ok(state.lastUpdatedAt, 'lastUpdatedAt was not written');
    assert.strictEqual(state.lastFailure, null);
  });

  await test('the same commit does not run the updater or restart', async () => {
    const remoteSha = 'b'.repeat(40);
    const stubs = stubCommon({
      remoteSha,
      appliedSha: remoteSha,
      updaterResult: { success: true, exitCode: 0, stdout: '', stderr: '' },
    });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'up-to-date');
    assert.strictEqual(stubs.wasUpdaterCalled(), false);
    assert.strictEqual(stubs.wasRestarted(), false);
  });

  await test('a local checkout already at the remote commit is recorded without reinstalling', async () => {
    const remoteSha = 'e'.repeat(40);
    const stubs = stubCommon({
      remoteSha,
      appliedSha: '',
      updaterResult: { success: true, exitCode: 0, stdout: '', stderr: '' },
    });
    manager.compareLocalToRemote = () => ({ relation: 'equal', localSha: remoteSha });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'up-to-date');
    assert.strictEqual(stubs.wasUpdaterCalled(), false);
    assert.strictEqual(stubs.wasRestarted(), false);
    assert.strictEqual(stubs.getWritten().lastAppliedSha, remoteSha);
  });

  await test('a checkout ahead of the remote is not downgraded', async () => {
    const stubs = stubCommon({
      remoteSha: '1'.repeat(40),
      appliedSha: '',
      updaterResult: { success: true, exitCode: 0, stdout: '', stderr: '' },
    });
    manager.compareLocalToRemote = () => ({ relation: 'ahead', localSha: '2'.repeat(40) });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'up-to-date');
    assert.strictEqual(result.localRelation, 'ahead');
    assert.strictEqual(stubs.wasUpdaterCalled(), false);
    assert.strictEqual(stubs.wasRestarted(), false);
  });

  await test('a diverged checkout is left alone', async () => {
    const stubs = stubCommon({
      remoteSha: '3'.repeat(40),
      appliedSha: '',
      updaterResult: { success: true, exitCode: 0, stdout: '', stderr: '' },
    });
    manager.compareLocalToRemote = () => ({ relation: 'diverged', localSha: '4'.repeat(40) });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'up-to-date');
    assert.strictEqual(result.localRelation, 'diverged');
    assert.strictEqual(stubs.wasUpdaterCalled(), false);
    assert.strictEqual(stubs.wasRestarted(), false);
  });

  await test('a failed updater records the failure and does not restart', async () => {
    const stubs = stubCommon({
      remoteSha: 'c'.repeat(40),
      appliedSha: 'b'.repeat(40),
      updaterResult: { success: false, exitCode: 1, stdout: 'partial', stderr: 'boom' },
    });

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'update-failed');
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(stubs.wasRestarted(), false);

    const state = stubs.getWritten();
    assert.strictEqual(state.lastFailure.stderr, 'boom');
    assert.strictEqual(state.lastAppliedSha, 'b'.repeat(40));
  });

  await test('a failed restart still reports the update as installed', async () => {
    stubCommon({
      remoteSha: 'd'.repeat(40),
      appliedSha: 'c'.repeat(40),
      updaterResult: { success: true, exitCode: 0, stdout: '', stderr: '' },
    });
    manager.scheduleRestart = () => {
      throw new Error('spawn failed');
    };

    const result = await withEnv('AUTO_UPDATE_ENABLED', 'true', () => manager.checkNow('test'));

    assert.strictEqual(result.status, 'updated');
    assert.strictEqual(result.restartMode, 'failed');
  });

  await test('detects process supervisors that own the restart', () => {
    assert.strictEqual(isSupervisedProcess({}), fs.existsSync('/.dockerenv'));
    assert.strictEqual(isSupervisedProcess({ pm_id: '3' }), true);
    assert.strictEqual(isSupervisedProcess({ PM2_HOME: '/home/user/.pm2' }), true);
    assert.strictEqual(isSupervisedProcess({ INVOCATION_ID: 'abc' }), true);
    assert.strictEqual(isSupervisedProcess({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }), true);
    assert.strictEqual(isSupervisedProcess({ DOCKER_CONTAINER: '1' }), true);
  });

  await test('the Windows updater launcher targets the bot root, not self updater/', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'self updater', 'start_updater.bat'),
      'utf8'
    );

    assert.ok(source.includes('for %%I in ("%UPDATER_DIR%..")'), 'does not climb to the bot root');
    assert.ok(source.includes('set "TARGET_DIR=%BOT_DIR%"'), 'wrong target directory');
    assert.ok(source.includes('--pid-file "%PID_FILE%"'), 'does not stop by PID file');
    assert.ok(source.includes('--start-cmd "%START_CMD%"'), 'does not restart the bot');
    assert.ok(source.includes('--lock-file'), 'does not share the updater lock');
    assert.ok(source.includes('\r\n'), 'batch file lost its CRLF line endings');
    assert.ok(!source.includes('set "STOP_PROCESS=node.exe"'), 'kills every node.exe again');
  });

  await Promise.all(pending);

  console.log(`\n${passed} passed, ${failed} failed\n`);

  fs.rmSync(STATE_FILE, { force: true });

  if (failed > 0) process.exit(1);
})();

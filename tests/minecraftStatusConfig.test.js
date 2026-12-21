/**
 * Minecraft status monitor configuration (`/setup` → Minecraft Server).
 *
 * Uses a temporary data file and a stubbed undici so no network or repo data
 * file is touched.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_FILE = path.join(os.tmpdir(), `minecraft-status-config-${process.pid}.json`);
process.env.MINECRAFT_STATUS_DATA_FILE = DATA_FILE;

// Stub undici before the manager loads its status module.
const undiciPath = require.resolve('undici');
require.cache[undiciPath] = {
  id: undiciPath,
  filename: undiciPath,
  loaded: true,
  exports: {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        online: true,
        host: 'example.com',
        port: 25565,
        ip_address: '203.0.113.10',
        version: { name_clean: '1.21.4' },
        players: { online: 0, max: 20, list: [] },
        motd: { clean: 'A test server' },
      }),
    }),
  },
};

const { minecraftStatusManager: manager } = require('../utils/status/minecraftStatusManager');
const engine = require('../utils/panel/settingsEngine');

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

(async () => {
  console.log('\n=== Minecraft setup config ===');

  await test('address alone stores the server without enabling the monitor', async () => {
    const config = await manager.updateMonitorConfig('guild-1', {
      host: 'Play.Example.COM:25566',
    });

    assert.strictEqual(config.host, 'play.example.com');
    assert.strictEqual(config.port, 25566);
    assert.strictEqual(config.channelId, null);
    assert.strictEqual(config.enabled, false);
  });

  await test('choosing a channel completes setup and auto-enables the monitor', async () => {
    const config = await manager.updateMonitorConfig('guild-1', { channelId: 'chan-1' });

    assert.strictEqual(config.channelId, 'chan-1');
    assert.strictEqual(config.enabled, true);
    assert.strictEqual(config.messageId, null);
  });

  await test('a deliberate disable survives later address edits', async () => {
    await manager.updateMonitorConfig('guild-1', { enabled: false });
    const config = await manager.updateMonitorConfig('guild-1', { host: 'other.example.com' });

    assert.strictEqual(config.enabled, false);
    assert.strictEqual(config.userDisabled, true);
    assert.strictEqual(config.host, 'other.example.com');
    assert.strictEqual(config.channelId, 'chan-1');
  });

  await test('enabling before the address and channel exist is rejected', async () => {
    await assert.rejects(
      () => manager.updateMonitorConfig('guild-2', { enabled: true }),
      /address and status channel/i
    );
  });

  await test('interval is clamped to the supported range', async () => {
    const short = await manager.updateMonitorConfig('guild-2', { intervalMinutes: 1 });
    assert.strictEqual(short.intervalMinutes, 5);

    const long = await manager.updateMonitorConfig('guild-2', { intervalMinutes: 9999 });
    assert.strictEqual(long.intervalMinutes, 120);
  });

  await test('invalid addresses and ports are rejected', async () => {
    await assert.rejects(
      () => manager.updateMonitorConfig('guild-2', { host: 'bad host!' }),
      /valid Minecraft host/i
    );
    await assert.rejects(
      () => manager.updateMonitorConfig('guild-2', { host: 'example.com:99999' }),
      /Port must be a whole number/i
    );
  });

  await test('the setup catalog exposes the Minecraft category and fields', () => {
    assert.ok(engine.CATEGORY_IDS.includes('minecraft'));

    const keys = engine.SETTINGS.minecraft.map((setting) => setting.key);
    assert.deepStrictEqual(keys, [
      'mcEnabled',
      'mcChannel',
      'mcAddress',
      'mcInterval',
      'mcCheckNow',
    ]);

    const action = engine.SETTINGS.minecraft.find((setting) => setting.kind === 'action');
    assert.strictEqual(typeof action.run, 'function');

    const addressSetting = engine.SETTINGS.minecraft.find((setting) => setting.key === 'mcAddress');
    assert.strictEqual(engine.readSetting(addressSetting, 'guild-1'), 'other.example.com');
  });

  await test('a DNS blip wrapped in "fetch failed" counts as transient', () => {
    const cause = new Error('getaddrinfo EAI_AGAIN api.mcsrvstat.us');
    cause.code = 'EAI_AGAIN';
    const wrapped = new TypeError('fetch failed');
    wrapped.cause = cause;

    assert.strictEqual(manager.isTransientStatusError(wrapped), true);
    assert.strictEqual(manager.isTransientStatusError(new Error('fetch failed')), false);
    assert.strictEqual(
      manager.isTransientStatusError(new Error('Status lookup failed with HTTP 500.')),
      false
    );
  });

  await Promise.all(pending);

  console.log(`\n${passed} passed, ${failed} failed\n`);

  fs.rmSync(DATA_FILE, { force: true });

  if (failed > 0) process.exit(1);
})();

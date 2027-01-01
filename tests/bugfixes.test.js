/**
 * Regression tests for bugs found by the offline command/route/core audit.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.stack || error.message}`);
    failed += 1;
  }
}

function stubModule(relativePath, exports) {
  const resolved = require.resolve(relativePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
  };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

function makeInteraction(overrides = {}) {
  const replies = [];
  const edits = [];
  const followUps = [];
  const sentMessage = {
    id: 'msg-1',
    createdAt: new Date(),
    createdTimestamp: 1000,
    react: async () => {},
    edit: async () => {},
  };
  return {
    id: 'i-1',
    guildId: 'g-1',
    guild: { id: 'g-1', name: 'Guild' },
    channel: { id: 'c-1', send: async () => sentMessage },
    user: {
      id: 'u-1',
      tag: 'user#0001',
      username: 'user',
      bot: false,
      toString: () => '<@u-1>',
      displayAvatarURL: () => 'https://example.invalid/a.png',
    },
    member: { id: 'u-1', permissions: { has: () => true } },
    client: { ws: { ping: 12 }, queues: new Map() },
    createdTimestamp: 900,
    options: {
      getString: () => 'test',
      getInteger: () => 1,
      getSubcommand: () => 'test',
      getUser: () => null,
    },
    async reply(payload) {
      replies.push(payload);
      this.replied = true;
      return { resource: { message: sentMessage } };
    },
    async editReply(payload) {
      edits.push(payload);
      return sentMessage;
    },
    async followUp(payload) {
      followUps.push(payload);
      return sentMessage;
    },
    async fetchReply() {
      return sentMessage;
    },
    replies,
    edits,
    followUps,
    sentMessage,
    ...overrides,
  };
}

(async () => {
  console.log('\nSettings / cooldowns');
  const settingsManager = require('../utils/core/settingsManager');

  await test('legacy single prefix survives normalization', async () => {
    const normalized = settingsManager.normalizeGuildSettings({ prefix: '?' });
    assert.deepStrictEqual(normalized.prefixes, ['?']);
    assert.strictEqual(normalized.prefix, '?');
  });

  await test('resetUserCooldowns does not clear longer user IDs and clears globals', async () => {
    const CooldownManager = require('../utils/core/cooldownManager');
    const cm = new CooldownManager();
    try {
      cm.setCooldown('123', 'ping', 60000);
      cm.setCooldown('1234', 'ping', 60000);
      cm.setGlobalCooldown('123', 60000);
      cm.resetUserCooldowns('123');
      assert.strictEqual(cm.getRemainingCooldown('123', 'ping'), 0);
      assert.ok(cm.getRemainingCooldown('1234', 'ping') > 0);
      assert.strictEqual(cm.getGlobalCooldown('123'), 0);
    } finally {
      cm.destroy();
    }
  });

  console.log('\nRelationships / moderation state');

  await test('relationship divorce only deletes the current guild marriage', async () => {
    const rm = require('../utils/relationshipManager');
    const originalData = rm.data;
    const originalSave = rm.save;
    rm.save = async () => {};
    try {
      rm.data = {
        marriages: {
          'g-1_u-1_u-2': { partner1: 'u-1', partner2: 'u-2', marriedAt: 1, anniversaryCount: 0 },
          'g-2_u-1_u-3': { partner1: 'u-1', partner2: 'u-3', marriedAt: 1, anniversaryCount: 0 },
        },
        proposals: {},
      };
      const result = await rm.divorce('g-2', 'u-1');
      assert.strictEqual(result.success, true);
      assert.ok(rm.data.marriages['g-1_u-1_u-2'], 'other guild marriage stays');
      assert.ok(!rm.data.marriages['g-2_u-1_u-3'], 'current guild marriage removed');
    } finally {
      rm.data = originalData;
      rm.save = originalSave;
    }
  });

  await test('raid join-log cleanup respects configured time window', async () => {
    const raid = require('../utils/moderation/raidProtectionManager');
    const originalData = raid.data;
    const originalSave = raid.save;
    raid.save = async () => {};
    try {
      raid.data = {
        settings: { 'g-1': { enabled: true, timeWindow: 300, joinRateLimit: 5 } },
        joinLog: {
          'g-1': [
            { userId: 'old', timestamp: Date.now() - 400_000 },
            { userId: 'mid', timestamp: Date.now() - 120_000 },
            { userId: 'recent', timestamp: Date.now() - 10_000 },
          ],
        },
        locked: {},
        verified: {},
      };
      raid.cleanupJoinLog();
      assert.deepStrictEqual(
        raid.data.joinLog['g-1'].map((e) => e.userId),
        ['mid', 'recent']
      );
    } finally {
      raid.data = originalData;
      raid.save = originalSave;
    }
  });

  await test('season username refresh does not overwrite with Unknown User', async () => {
    const sm = require('../utils/season/seasonManager');
    const originalData = sm.data;
    const originalSave = sm.save;
    sm.save = async () => {};
    try {
      sm.data = {
        seasons: {
          'g-1': {
            test: {
              leaderboard: {
                'u-1': { username: 'RealName', balance: 0, xp: 0, level: 1 },
              },
            },
          },
        },
      };
      sm.getCurrentSeason = () => 'test';
      await sm.refreshSeasonStats('g-1', 'test', () => ({
        username: 'Unknown User',
        balance: 10,
        xp: 5,
        level: 2,
      }));
      assert.strictEqual(sm.data.seasons['g-1'].test.leaderboard['u-1'].username, 'RealName');
      assert.strictEqual(sm.data.seasons['g-1'].test.leaderboard['u-1'].balance, 10);
    } finally {
      sm.data = originalData;
      sm.save = originalSave;
    }
  });

  await test('autoBackup includes SQLite database files', async () => {
    const AutoBackup = require('../utils/core/autoBackup');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autobackup-'));
    const dataDir = path.join(tmp, 'data');
    const backupDir = path.join(dataDir, 'backups');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'bot.sqlite'), 'sqlite');
    fs.writeFileSync(path.join(dataDir, 'bot.sqlite-wal'), 'wal');
    fs.writeFileSync(path.join(dataDir, 'economy.json'), '{}');
    try {
      const backup = new AutoBackup({
        dataDir,
        backupDir,
        schedules: { daily: { enabled: false }, weekly: { enabled: false } },
      });
      const info = backup.createBackup('manual');
      assert.ok(info, 'backup info returned');
      const names = fs.readdirSync(info.path);
      assert.ok(names.includes('bot.sqlite'), 'sqlite copied');
      assert.ok(names.includes('bot.sqlite-wal'), 'sqlite wal copied');
      assert.ok(names.includes('economy.json'), 'json copied');
      assert.strictEqual(info.filesBackedUp, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('\nSlash commands');

  await test('/ping reports a numeric roundtrip latency', async () => {
    const ping = require('../slashCommands/utility/ping');
    const interaction = makeInteraction();
    await ping.execute(interaction);
    const embed = interaction.edits[0].embeds[0].toJSON();
    assert.ok(!embed.fields[0].value.includes('NaN'), embed.fields[0].value);
  });

  await test('/propose reacts on the created message, not the callback response', async () => {
    const restoreRm = stubModule('../utils/relationshipManager', {
      propose: async () => ({ success: true }),
    });
    let reactions = 0;
    const sentMessage = {
      react: async () => {
        reactions += 1;
      },
    };
    const interaction = makeInteraction({
      options: {
        getUser: () => ({
          id: 'u-2',
          bot: false,
          toString: () => '<@u-2>',
          displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
        }),
      },
      reply: async () => ({ resource: { message: sentMessage } }),
    });
    try {
      const propose = require('../slashCommands/fun/propose');
      await propose.execute(interaction);
      assert.strictEqual(reactions, 2);
    } finally {
      restoreRm();
      delete require.cache[require.resolve('../slashCommands/fun/propose')];
    }
  });

  await test('/accept passes the proposer id from pending proposals', async () => {
    const calls = [];
    const restoreRm = stubModule('../utils/relationshipManager', {
      getPendingProposals: () => [{ proposerId: 'u-proposer', createdAt: 1 }],
      acceptProposal: async (...args) => {
        calls.push(args);
        return { success: true };
      },
    });
    const restoreAch = stubModule('../utils/achievementManager', { syncUser: async () => {} });
    const interaction = makeInteraction();
    try {
      const accept = require('../slashCommands/fun/accept');
      await accept.execute(interaction);
      assert.deepStrictEqual(calls[0], ['g-1', 'u-1', 'u-proposer']);
      assert.ok(interaction.replies[0].embeds, 'marriage embed sent');
    } finally {
      restoreAch();
      restoreRm();
      delete require.cache[require.resolve('../slashCommands/fun/accept')];
    }
  });

  await test('/coinflip records boolean losses and wins', async () => {
    const recorded = [];
    const restoreEcon = stubModule('../utils/economyManager', {
      getUserData: () => ({ balance: 1000 }),
      removeMoney: async () => true,
      addMoney: async () => {},
    });
    const restoreStats = stubModule('../utils/gameStatsManager', {
      recordCoinflip: async (userId, won) => recorded.push(won),
    });
    const originalRandom = Math.random;
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (fn) => {
      fn();
      return 0;
    };
    try {
      const coinflip = require('../slashCommands/fun/coinflip');
      const options = (choice) => ({
        getString: () => choice,
        getInteger: () => 10,
      });
      Math.random = () => 0.99; // tails
      await coinflip.execute(makeInteraction({ options: options('heads') }));
      Math.random = () => 0.01; // heads
      await coinflip.execute(makeInteraction({ options: options('heads') }));
      assert.deepStrictEqual(recorded, [false, true]);
    } finally {
      global.setTimeout = originalSetTimeout;
      Math.random = originalRandom;
      restoreStats();
      restoreEcon();
      delete require.cache[require.resolve('../slashCommands/fun/coinflip')];
    }
  });

  console.log('\nPrefix commands');

  await test('!wordle quit ends an active game', async () => {
    const wordle = require('../commands/fun/wordle');
    const replies = [];
    const message = {
      author: { id: 'wordle-user-1' },
      channel: { id: 'c-1' },
      reply: async (payload) => {
        replies.push(payload);
        return {
          react: async () => {},
          edit: async () => {},
          awaitReactions: async () => new Map(),
        };
      },
    };
    await wordle.execute(message, [], {});
    await wordle.execute(message, ['quit'], {});
    const last = JSON.stringify(replies[replies.length - 1]);
    assert.ok(last.includes('Game ended'), last);
    assert.ok(last.includes('word was'), last);
  });

  await test('!warn stores the warning in moderationManager', async () => {
    const warnings = [];
    const restoreMod = stubModule('../utils/moderationManager', {
      addWarning: async (...args) => warnings.push(args),
    });
    try {
      const warn = require('../commands/moderation/warn');
      const replies = [];
      const message = {
        guild: { name: 'Guild' },
        guildId: 'g-1',
        author: { id: 'mod-1', tag: 'mod#0001' },
        member: { id: 'mod-1', permissions: { has: () => true } },
        channel: { send: async () => {} },
        mentions: {
          members: {
            first: () => ({
              id: 'target-1',
              user: { tag: 'target#0001' },
              send: async () => {},
            }),
          },
        },
        reply: async (payload) => {
          replies.push(payload);
          return {};
        },
      };
      await warn.execute(message, ['@target', 'spam'], {});
      assert.strictEqual(warnings.length, 1);
      assert.deepStrictEqual(warnings[0], ['g-1', 'target-1', 'mod-1', 'spam']);
    } finally {
      restoreMod();
      delete require.cache[require.resolve('../commands/moderation/warn')];
    }
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();

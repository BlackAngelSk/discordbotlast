/**
 * Public API route behaviour tests: scope enforcement on guild routes, and
 * correct manager lookups for economy, pets and AFK.
 */
'use strict';

const assert = require('assert');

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

(async () => {
  const { Collection } = require('discord.js');
  const apiKeys = require('../api/apiKeys');
  const { createPublicApiApp } = require('../api/server');
  const afkManager = require('../utils/afkManager');
  const petManager = require('../utils/economy/petManager');
  const economyManager = require('../utils/economy/economyManager');

  const guildId = '666666666666666666';
  const userId = '111111111111111111';
  const guild = {
    id: guildId,
    name: 'Test Guild',
    ownerId: '1',
    memberCount: 2,
    iconURL: () => null,
    createdAt: new Date('2020-01-01T00:00:00Z'),
  };
  const client = {
    guilds: { cache: new Collection([[guildId, guild]]) },
    users: { cache: new Collection() },
    channels: { cache: new Collection() },
    ws: { ping: 12 },
    isReady: () => true,
  };

  const originalValidate = apiKeys.validate;
  const originalAfkData = afkManager.data;
  const originalPetData = petManager.data;
  const originalEconomyData = economyManager.data;

  const server = await new Promise((resolve) => {
    const listener = createPublicApiApp(client).listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const asKey = (scopes, guildIds = []) => {
    apiKeys.validate = (key) =>
      key === 'dbot_test' ? { key, keyHash: 'dbot_test', scopes, guildIds } : null;
  };
  const get = (route, key = 'dbot_test') =>
    fetch(`${base}${route}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });

  try {
    // ── Scope enforcement on every guild route ─────────────────────────────
    asKey([]);
    const guildRoutes = [
      `/guilds/${guildId}`,
      `/guilds/${guildId}/settings`,
      `/guilds/${guildId}/economy`,
      `/guilds/${guildId}/leaderboard`,
      `/guilds/${guildId}/moderation/warnings`,
      `/guilds/${guildId}/commands`,
      `/guilds/${guildId}/suggestions`,
      `/guilds/${guildId}/pets/${userId}`,
      `/guilds/${guildId}/afk/${userId}`,
    ];

    await test('guild routes reject a key with no scopes', async () => {
      for (const route of guildRoutes) {
        const res = await get(route);
        assert.strictEqual(res.status, 403, `${route} should be 403 for a scope-less key`);
      }
    });

    await test('guild routes reject a key without access to that guild', async () => {
      asKey(['read'], ['999999999999999999']);
      for (const route of guildRoutes) {
        const res = await get(route);
        assert.strictEqual(res.status, 403, `${route} should be 403 for another guild`);
      }
    });

    await test('read scope allows every guild route', async () => {
      asKey(['read']);
      for (const route of guildRoutes) {
        const res = await get(route);
        assert.strictEqual(res.status, 200, `${route} should be 200 for read scope`);
      }
    });

    await test('moderation scope can read warnings but not other guild routes', async () => {
      asKey(['moderation']);
      assert.strictEqual((await get(`/guilds/${guildId}/moderation/warnings`)).status, 200);
      assert.strictEqual((await get(`/guilds/${guildId}/settings`)).status, 403);
      assert.strictEqual((await get('/bot/stats')).status, 403);
    });

    // ── Economy summary uses data.users ─────────────────────────────────────
    await test('economy summary aggregates users belonging to the guild', async () => {
      asKey(['read']);
      economyManager.data = {
        users: {
          u1: { balance: 100, xp: 10, guilds: [guildId] },
          u2: { balance: 50, xp: 30, guilds: [guildId] },
          u3: { balance: 999, xp: 99, guilds: ['other'] },
        },
        shops: {},
      };
      const res = await get(`/guilds/${guildId}/economy`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.totalUsers, 2);
      assert.strictEqual(body.totalBalance, 150);
      assert.strictEqual(body.totalXp, 40);
      assert.strictEqual(body.averageBalance, 75);
    });

    // ── Pet lookup argument order ───────────────────────────────────────────
    await test('pet endpoint looks up (guildId, userId), not the reverse', async () => {
      asKey(['read']);
      petManager.data = {
        [petManager.key(guildId, userId)]: {
          type: 'cat',
          name: 'Mia',
          hunger: 80,
          happiness: 80,
          xp: 0,
          level: 1,
          lastUpdate: Date.now(),
        },
      };
      const res = await get(`/guilds/${guildId}/pets/${userId}`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.ok(body.pet, 'pet should be found');
      assert.strictEqual(body.pet.name, 'Mia');

      const missing = await (await get(`/guilds/${guildId}/pets/999`)).json();
      assert.strictEqual(missing.pet, null);
    });

    // ── AFK lookup argument order ───────────────────────────────────────────
    await test('afk endpoint looks up (guildId, userId), not the reverse', async () => {
      asKey(['read']);
      afkManager.data = { [guildId]: { [userId]: { reason: 'BRB', timestamp: Date.now() } } };
      const res = await get(`/guilds/${guildId}/afk/${userId}`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.ok(body.afk, 'afk entry should be found');
      assert.strictEqual(body.afk.reason, 'BRB');

      const missing = await (await get(`/guilds/${guildId}/afk/999`)).json();
      assert.strictEqual(missing.afk, null);
    });
  } finally {
    apiKeys.validate = originalValidate;
    afkManager.data = originalAfkData;
    petManager.data = originalPetData;
    economyManager.data = originalEconomyData;
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();

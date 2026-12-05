/**
 * Humble Bundle alerts: diffing new/ended bundles, seeding on setup and the
 * poll loop that posts to a channel. Network and Discord are stubbed.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const alertsModule = require('../utils/bundles/humbleBundleAlerts');

const {
  HumbleBundleAlertsManager,
  sanitizeTypes,
  shouldPostDailyDigest,
  localDateKey,
  clampDailyHour,
  POLL_INTERVAL,
} = alertsModule;

let passed = 0;
let failed = 0;
let queue = Promise.resolve();

function test(name, fn) {
  queue = queue.then(async () => {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (error) {
      failed++;
      console.log(`  ❌ ${name}`);
      console.log(`     ${error.message}`);
    }
  });
  return queue;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeBundle(slug, { hours = 72, title = `Bundle ${slug}`, type = 'games' } = {}) {
  const item = {
    title: `Game ${slug}`,
    msrp: { amount: 19.99, currency: 'USD' },
  };

  return {
    slug,
    type,
    title,
    url: `https://www.humblebundle.com/${type}/${slug}`,
    headline: 'Test headline',
    endDate: new Date(Date.now() + hours * HOUR),
    startDate: new Date(Date.now() - 5 * DAY),
    remainingMs: hours * HOUR,
    ended: hours <= 0,
    value: { amount: 100, currency: 'USD' },
    tiers: [
      {
        name: 'Tier 1',
        price: { amount: 5, currency: 'EUR' },
        cumulativeItems: [item],
      },
    ],
    items: [item],
    image: null,
  };
}

function makeManager() {
  const manager = new HumbleBundleAlertsManager();
  manager.dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-alerts-')), 'alerts.json');
  manager.data = { guilds: {} };
  return manager;
}

/** Fake Discord client with one text channel that records sends and deletions. */
function makeClient(channelId = 'chan-1') {
  const sent = [];
  const deleted = [];
  const edits = [];
  const messages = new Map();
  let nextId = 1000;

  const channel = {
    id: channelId,
    isTextBased: () => true,
    send: async (payload) => {
      const id = `msg-${(nextId += 1)}`;
      const message = {
        id,
        payload,
        edit: async (nextPayload) => {
          edits.push({ id, payload: nextPayload });
          message.payload = nextPayload;
        },
        delete: async () => {
          deleted.push(id);
          messages.delete(id);
        },
      };
      messages.set(id, message);
      sent.push(payload);
      return message;
    },
    messages: {
      fetch: async (id) => {
        if (!messages.has(id)) {
          const message = {
            id,
            edit: async (payload) => edits.push({ id, payload }),
            delete: async () => {
              deleted.push(id);
              messages.delete(id);
            },
          };
          messages.set(id, message);
        }
        return messages.get(id);
      },
    },
  };

  return {
    sent,
    deleted,
    edits,
    client: { channels: { cache: new Map([[channelId, channel]]) } },
  };
}

// ============================================================
console.log('\n=== Config helpers ===');
// ============================================================

test('sanitizeTypes normalises input', () => {
  assert.deepStrictEqual(sanitizeTypes('all'), ['games', 'books', 'software']);
  assert.deepStrictEqual(sanitizeTypes('books'), ['books']);
  assert.deepStrictEqual(sanitizeTypes(['books', 'books', 'software']), ['books', 'software']);
  assert.deepStrictEqual(sanitizeTypes('nonsense'), ['games']);
  assert.deepStrictEqual(sanitizeTypes(undefined), ['games']);
});

test('polling runs every 30 minutes', () => {
  assert.strictEqual(POLL_INTERVAL, 30 * 60 * 1000);
});

test('shouldPostDailyDigest respects the enabled flag, local hour and day key', () => {
  const config = {
    channelId: 'chan-1',
    dailyEnabled: true,
    dailyHour: 9,
    lastDigestDate: null,
  };

  assert.strictEqual(shouldPostDailyDigest(config, new Date(2026, 11, 5, 10, 0, 0)), true);
  assert.strictEqual(
    shouldPostDailyDigest(config, new Date(2026, 11, 5, 8, 0, 0)),
    false,
    'before the configured hour'
  );
  assert.strictEqual(
    shouldPostDailyDigest({ ...config, lastDigestDate: '2026-12-05' }, new Date(2026, 11, 5, 10)),
    false,
    'already posted today'
  );
  assert.strictEqual(
    shouldPostDailyDigest({ ...config, dailyEnabled: false }, new Date(2026, 11, 5, 10)),
    false,
    'explicitly disabled'
  );
  assert.strictEqual(
    shouldPostDailyDigest({ ...config, channelId: null }, new Date(2026, 11, 5, 10)),
    false,
    'no channel'
  );
  assert.strictEqual(localDateKey(new Date(2026, 11, 5, 23, 59)), '2026-12-05');
  assert.strictEqual(clampDailyHour(25), 9);
  assert.strictEqual(clampDailyHour(-1), 9);
});

// ============================================================
console.log('\n=== diff ===');
// ============================================================

test('diff reports new bundles and records them', () => {
  const manager = makeManager();
  const config = { seen: {} };

  const { fresh, ended } = manager.diff(config, [makeBundle('alpha'), makeBundle('beta')]);

  assert.deepStrictEqual(
    fresh.map((bundle) => bundle.slug),
    ['alpha', 'beta']
  );
  assert.deepStrictEqual(ended, []);
  assert.deepStrictEqual(Object.keys(config.seen).sort(), ['alpha', 'beta']);
  assert.ok(config.seen.alpha.endDate, 'end date stored');
});

test('diff does not re-announce a bundle that is already known', () => {
  const manager = makeManager();
  const config = { seen: {} };
  manager.diff(config, [makeBundle('alpha')]);

  const { fresh } = manager.diff(config, [makeBundle('alpha')]);
  assert.deepStrictEqual(fresh, []);
});

test('diff reports ended bundles and drops them from the seen list', () => {
  const manager = makeManager();
  const config = {
    seen: {
      gone: {
        title: 'Gone Bundle',
        url: 'https://www.humblebundle.com/games/gone',
        endDate: new Date(Date.now() - HOUR).toISOString(),
      },
      live: {
        title: 'Live Bundle',
        url: 'https://www.humblebundle.com/games/live',
        endDate: new Date(Date.now() + DAY).toISOString(),
      },
    },
  };

  const { fresh, ended } = manager.diff(config, []);

  assert.deepStrictEqual(fresh, []);
  assert.deepStrictEqual(
    ended.map((entry) => entry.slug),
    ['gone']
  );
  assert.deepStrictEqual(Object.keys(config.seen), ['live']);
});

test('diff follows an extended end date instead of re-announcing', () => {
  const manager = makeManager();
  const config = { seen: {} };
  manager.diff(config, [makeBundle('alpha', { hours: 24 })]);

  const extended = makeBundle('alpha', { hours: 240 });
  const { fresh } = manager.diff(config, [extended]);

  assert.deepStrictEqual(fresh, [], 'not treated as new');
  assert.strictEqual(config.seen.alpha.endDate, extended.endDate.toISOString());
});

test('diff ignores bundles that already ended in the current fetch', () => {
  const manager = makeManager();
  const config = { seen: {} };

  const { fresh } = manager.diff(config, [makeBundle('expired', { hours: -2 })]);

  assert.deepStrictEqual(fresh, []);
  assert.deepStrictEqual(Object.keys(config.seen), []);
});

// ============================================================
console.log('\n=== enable ===');
// ============================================================

test('enable seeds live bundles so setup does not spam the channel', async () => {
  const manager = makeManager();
  manager.fetcher = async () => ({
    bundles: [makeBundle('alpha'), makeBundle('beta')],
    fetchedAt: new Date().toISOString(),
  });

  const result = await manager.enable('guild-1', 'chan-1', { types: 'all' });

  assert.strictEqual(result.seeded, 2);
  assert.strictEqual(manager.getGuildConfig('guild-1').channelId, 'chan-1');
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').types, ['games', 'books', 'software']);
  assert.strictEqual(manager.getGuildConfig('guild-1').dailyEnabled, true);
  assert.strictEqual(manager.getGuildConfig('guild-1').dailyHour, 9);
  assert.deepStrictEqual(Object.keys(manager.getGuildConfig('guild-1').seen).sort(), [
    'alpha',
    'beta',
  ]);
  assert.ok(fs.existsSync(manager.dataFile), 'config persisted');
});

test('enable survives a fetch failure and still stores the channel', async () => {
  const manager = makeManager();
  manager.fetcher = async () => {
    throw new Error('HTTP 503');
  };

  const result = await manager.enable('guild-1', 'chan-1', { types: ['games'] });

  assert.strictEqual(result.seeded, 0);
  assert.strictEqual(manager.getGuildConfig('guild-1').channelId, 'chan-1');
});

test('updateConfig patches types, daily settings and enabled state', async () => {
  const manager = makeManager();
  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    dailyEnabled: false,
    dailyHour: 9,
    seen: {},
  };

  const updated = await manager.updateConfig('guild-1', {
    types: ['books', 'software'],
    dailyEnabled: true,
    dailyHour: 18,
    enabled: false,
  });

  assert.deepStrictEqual(updated.types, ['books', 'software']);
  assert.strictEqual(updated.dailyEnabled, true);
  assert.strictEqual(updated.dailyHour, 18);
  assert.strictEqual(updated.enabled, false);
  await assert.rejects(
    () => manager.updateConfig('missing', { enabled: true }),
    /Pick the Humble Bundle channel first/
  );
});

// ============================================================
console.log('\n=== poll ===');
// ============================================================

test('poll posts one message per new bundle and remembers its id', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  manager.client = client;
  manager.fetcher = async () => ({
    bundles: [makeBundle('alpha'), makeBundle('beta')],
    fetchedAt: new Date().toISOString(),
  });

  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    seen: {},
  };

  await manager.poll();

  assert.strictEqual(sent.length, 2, 'one message per bundle');
  assert.ok(sent[0].embeds[0].data.title.includes('New games bundle: Bundle alpha'));

  const seen = manager.getGuildConfig('guild-1').seen;
  assert.ok(seen.alpha.messageId, 'announcement id stored');
  assert.ok(seen.beta.messageId);

  await manager.poll();
  assert.strictEqual(sent.length, 2, 'no repeat announcement');
});

test('poll creates the daily digest once and edits it the next day', async () => {
  const manager = makeManager();
  const { client, sent, edits } = makeClient();
  manager.client = client;

  const bundle = makeBundle('alpha');
  manager.fetcher = async () => ({
    bundles: [bundle],
    fetchedAt: new Date().toISOString(),
  });

  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    seen: { alpha: manager.toSeenEntry(bundle) },
    dailyEnabled: true,
    dailyHour: 0,
    lastDigestDate: null,
  };

  await manager.poll();

  assert.strictEqual(sent.length, 1, 'only the digest is posted, not a duplicate alert');
  const embed = sent[0].embeds[0].data;
  assert.ok(embed.title.includes('Daily Humble Bundle update'));
  assert.ok(embed.fields[0].value.includes('€5.00'), 'tier price in the digest');
  assert.ok(embed.fields[0].value.includes('Game alpha ($19.99)'), 'game MSRP in the digest');

  const config = manager.getGuildConfig('guild-1');
  assert.ok(config.lastDigestDate, 'day marked');
  assert.strictEqual(config.digestMessageIds.length, 1);

  await manager.poll();
  assert.strictEqual(sent.length, 1, 'same day does not post again');

  config.lastDigestDate = '2000-01-01';
  await manager.poll();
  assert.strictEqual(sent.length, 1, 'next day edits the existing digest');
  assert.strictEqual(edits.length, 1);
  assert.ok(edits[0].payload.embeds[0].data.fields[0].value.includes('Game alpha'));
});

test('postDigestNow posts/edits the digest on demand', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  manager.client = client;
  manager.fetcher = async () => ({
    bundles: [makeBundle('alpha')],
    fetchedAt: new Date().toISOString(),
  });
  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    dailyEnabled: true,
    dailyHour: 9,
    seen: {},
  };

  const result = await manager.postDigestNow('guild-1');

  assert.strictEqual(result.messages, 1);
  assert.strictEqual(result.bundles, 1);
  assert.strictEqual(sent.length, 1);
  assert.ok(manager.getGuildConfig('guild-1').lastDigestDate);
});

test('poll deletes the announcement message when a bundle ends', async () => {
  const manager = makeManager();
  const { client, sent, deleted } = makeClient();
  manager.client = client;
  manager.fetcher = async () => ({ bundles: [], fetchedAt: new Date().toISOString() });

  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    seen: {
      gone: {
        title: 'Gone Bundle',
        url: 'https://www.humblebundle.com/games/gone',
        endDate: new Date(Date.now() - HOUR).toISOString(),
        messageId: 'msg-999',
      },
    },
  };

  await manager.poll();

  assert.deepStrictEqual(deleted, ['msg-999'], 'announcement removed');
  assert.strictEqual(sent.length, 0, 'no extra notice needed');
  assert.deepStrictEqual(Object.keys(manager.getGuildConfig('guild-1').seen), []);
});

test('poll posts an ended notice when the message cannot be deleted', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  manager.client = client;
  manager.fetcher = async () => ({ bundles: [], fetchedAt: new Date().toISOString() });

  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    seen: {
      gone: {
        title: 'Gone Bundle',
        url: 'https://www.humblebundle.com/games/gone',
        endDate: new Date(Date.now() - HOUR).toISOString(),
      },
    },
  };

  await manager.poll();

  assert.strictEqual(sent.length, 1);
  const embed = sent[0].embeds[0].data;
  assert.ok(embed.title.includes('Bundle ended'), embed.title);
  assert.ok(embed.description.includes('Gone Bundle'));
});

test('poll skips guilds without a channel or when disabled', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  manager.client = client;
  let calls = 0;
  manager.fetcher = async () => {
    calls++;
    return { bundles: [makeBundle('alpha')], fetchedAt: new Date().toISOString() };
  };

  manager.data.guilds['no-channel'] = { types: ['games'], enabled: true, seen: {} };
  manager.data.guilds['paused'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: false,
    seen: {},
  };

  await manager.poll();

  assert.strictEqual(calls, 0, 'nothing fetched');
  assert.strictEqual(sent.length, 0);
});

// ============================================================
console.log('\n=== message building ===');
// ============================================================

test('new-bundle embed carries the card and links to the bundle', () => {
  const manager = makeManager();
  const embed = manager.buildBundleEmbed(makeBundle('alpha')).embeds[0].data;

  assert.ok(embed.title.includes('New games bundle: Bundle alpha'), embed.title);
  assert.strictEqual(embed.url, 'https://www.humblebundle.com/games/alpha');
  assert.ok(embed.description.includes('left'));
  assert.ok(embed.description.includes('[Open bundle]'));
});

test('ended embed links each bundle', () => {
  const manager = makeManager();
  const payload = manager.buildEndedPayload([
    { slug: 'gone', title: 'Gone Bundle', url: 'https://www.humblebundle.com/games/gone' },
  ]);

  const embed = payload.embeds[0].data;
  assert.ok(embed.title.includes('Bundle ended'));
  assert.ok(embed.description.includes('[Gone Bundle](https://www.humblebundle.com/games/gone)'));
});

// ============================================================
console.log('\n=== status ===');
// ============================================================

test('getStatus summarises tracking state', () => {
  const manager = makeManager();
  const soon = new Date(Date.now() + 5 * HOUR).toISOString();
  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    lastCheckedAt: new Date().toISOString(),
    seen: {
      alpha: { title: 'Alpha', endDate: soon },
      beta: { title: 'Beta', endDate: new Date(Date.now() + 5 * DAY).toISOString() },
    },
  };

  const status = manager.getStatus('guild-1');

  assert.strictEqual(status.channelId, 'chan-1');
  assert.strictEqual(status.tracked, 2);
  assert.strictEqual(status.nextEndAt, soon);
  assert.strictEqual(manager.getStatus('unknown'), null);
});

// ============================================================
console.log('\n=== delivery failures ===');
// ============================================================

test('poll keeps a bundle unseen when the channel rejects the message', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  const channel = client.channels.cache.get('chan-1');
  const realSend = channel.send;
  let fail = true;
  channel.send = async (payload) => {
    if (fail) throw new Error('Missing Permissions');
    return realSend(payload);
  };

  manager.client = client;
  manager.fetcher = async () => ({
    bundles: [makeBundle('alpha')],
    fetchedAt: new Date().toISOString(),
  });
  manager.data.guilds['guild-1'] = {
    channelId: 'chan-1',
    types: ['games'],
    enabled: true,
    seen: {},
  };

  await manager.poll();
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(
    manager.getGuildConfig('guild-1').seen.alpha,
    undefined,
    'a bundle that never reached the channel must not be marked as seen'
  );

  fail = false;
  await manager.poll();
  assert.strictEqual(sent.length, 1, 'the alert is retried on the next poll');
  assert.ok(manager.getGuildConfig('guild-1').seen.alpha.messageId);
});

test('poll does not consume alerts when the channel is gone', async () => {
  const manager = makeManager();
  const { client, sent } = makeClient();
  client.channels.fetch = async () => {
    throw new Error('Unknown Channel');
  };
  manager.client = client;
  manager.fetcher = async () => ({
    bundles: [makeBundle('alpha')],
    fetchedAt: new Date().toISOString(),
  });
  manager.data.guilds['guild-1'] = {
    channelId: 'deleted-channel',
    types: ['games'],
    enabled: true,
    seen: {},
  };

  await manager.poll();
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(manager.getGuildConfig('guild-1').seen.alpha, undefined);

  manager.getGuildConfig('guild-1').channelId = 'chan-1';
  await manager.poll();
  assert.strictEqual(sent.length, 1, 'posting resumes once the channel is usable');
});

queue.then(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
  console.log(`${'='.repeat(50)}`);
  if (failed > 0) process.exit(1);
});

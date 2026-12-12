/**
 * Steam wishlist price watcher: parsing, persistence, polling and alert
 * dedupe. Network and Discord are stubbed.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const wishlist = require('../utils/steam/steamWishlistManager');
const {
  SteamWishlistManager,
  formatPrice,
  normalizeAppId,
  parsePriceOverview,
  parseTargetPrice,
  searchApps,
  shouldNotifyPriceChange,
} = wishlist;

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

function makeInfo(
  appId,
  { final = 59.99, initial = 59.99, currency = 'EUR', discountPercent = 0, name } = {}
) {
  return {
    appId: String(appId),
    name: name || `Game ${appId}`,
    price: {
      final,
      initial,
      discountPercent,
      currency,
      free: final === 0 && initial > 0,
      available: true,
    },
  };
}

function makeManager(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-wishlist-'));
  const dataFile = path.join(dir, 'steamWishlist.json');
  let clock = Date.parse('2026-12-11T12:00:00Z');
  const sent = [];

  const manager = new SteamWishlistManager({
    dataFile,
    now: () => clock,
    fetcher: async (appId) => makeInfo(appId),
    notifier: async (payload) => {
      sent.push(payload);
      return true;
    },
    logger: { log() {}, warn() {}, error() {} },
    ...options,
  });

  return {
    manager,
    sent,
    dataFile,
    dir,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('normalizeAppId accepts ids, store links and steam protocol', () => {
  assert.strictEqual(normalizeAppId('1091500'), '1091500');
  assert.strictEqual(normalizeAppId('000730'), '730');
  assert.strictEqual(
    normalizeAppId('https://store.steampowered.com/app/1091500/Cyberpunk_2077/'),
    '1091500'
  );
  assert.strictEqual(normalizeAppId('https://store.steampowered.com/app/730'), '730');
  assert.strictEqual(normalizeAppId('steam://store/730'), '730');
  assert.strictEqual(normalizeAppId('not a game'), null);
  assert.strictEqual(normalizeAppId('https://store.steampowered.com.evil.com/app/1/'), null);
});

test('parseTargetPrice handles local formats and rejects junk', () => {
  assert.strictEqual(parseTargetPrice('19.99'), 19.99);
  assert.strictEqual(parseTargetPrice('19,99'), 19.99);
  assert.strictEqual(parseTargetPrice('€19.99'), 19.99);
  assert.strictEqual(parseTargetPrice('19'), 19);
  assert.strictEqual(parseTargetPrice(''), null);
  assert.strictEqual(parseTargetPrice(undefined), null);
  assert.ok(Number.isNaN(parseTargetPrice('abc')));
  assert.ok(Number.isNaN(parseTargetPrice('0')));
  assert.ok(Number.isNaN(parseTargetPrice('-5')));
  assert.ok(Number.isNaN(parseTargetPrice('1.999')));
});

test('parsePriceOverview reads paid, discounted and free games', () => {
  const paid = parsePriceOverview({
    price_overview: {
      currency: 'EUR',
      initial: 5999,
      final: 2999,
      discount_percent: 50,
    },
  });
  assert.strictEqual(paid.final, 29.99);
  assert.strictEqual(paid.initial, 59.99);
  assert.strictEqual(paid.discountPercent, 50);
  assert.strictEqual(paid.free, false);

  const free = parsePriceOverview({ is_free: true });
  assert.strictEqual(free.final, 0);
  assert.strictEqual(free.free, true);

  assert.strictEqual(parsePriceOverview({}), null);
});

test('shouldNotifyPriceChange alerts on drops, targets and never repeats a price', () => {
  assert.strictEqual(shouldNotifyPriceChange({ previousPrice: 59.99, currentPrice: 29.99 }), true);
  assert.strictEqual(shouldNotifyPriceChange({ previousPrice: 29.99, currentPrice: 59.99 }), false);
  assert.strictEqual(
    shouldNotifyPriceChange({ previousPrice: 59.99, currentPrice: 19.99, targetPrice: 20 }),
    true
  );
  assert.strictEqual(
    shouldNotifyPriceChange({
      previousPrice: 59.99,
      currentPrice: 19.99,
      targetPrice: 20,
      lastNotifiedPrice: 19.99,
    }),
    false
  );
  assert.strictEqual(
    shouldNotifyPriceChange({
      previousPrice: 19.99,
      currentPrice: 9.99,
      lastNotifiedPrice: 19.99,
    }),
    true
  );
  assert.strictEqual(shouldNotifyPriceChange({ previousPrice: null, currentPrice: 9.99 }), false);
});

test('formatPrice uses the Steam currency formatting', () => {
  assert.strictEqual(formatPrice(59.99, 'EUR'), '59,99€');
  assert.strictEqual(formatPrice(59.99, 'USD'), '$59.99');
  assert.strictEqual(formatPrice(0, 'EUR'), 'Free');
  assert.strictEqual(formatPrice(null, 'EUR'), '—');
});

test('addWatch stores a baseline and persists it', async () => {
  const { manager, dataFile } = makeManager();

  const result = await manager.addWatch({
    userId: 'u1',
    appId: '1091500',
    targetPrice: 19.99,
    guildId: 'g1',
    channelId: 'c1',
  });

  assert.strictEqual(result.updated, false);
  assert.strictEqual(result.watch.appId, '1091500');
  assert.strictEqual(result.watch.name, 'Game 1091500');
  assert.strictEqual(result.watch.lastPrice, 59.99);
  assert.strictEqual(result.watch.targetPrice, 19.99);
  assert.strictEqual(result.watch.currency, 'EUR');

  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.strictEqual(saved.users.u1.watches.length, 1);
  assert.strictEqual(saved.users.u1.watches[0].channelId, 'c1');
});

test('addWatch keeps lastPrice null when Steam is unreachable', async () => {
  const { manager } = makeManager({
    fetcher: async () => {
      throw new Error('Steam is down');
    },
  });

  const result = await manager.addWatch({ userId: 'u1', appId: '730' });

  assert.strictEqual(result.fetched, false);
  assert.strictEqual(result.watch.lastPrice, null, 'null must not become 0');
  assert.strictEqual(result.watch.lastNotifiedPrice, null);
});

test('addWatch updates the target instead of duplicating a watch', async () => {
  const { manager } = makeManager();

  await manager.addWatch({ userId: 'u1', appId: '1091500', targetPrice: 20 });
  const result = await manager.addWatch({ userId: 'u1', appId: '1091500', targetPrice: 15 });

  assert.strictEqual(result.updated, true);
  assert.strictEqual(manager.getWatchCount('u1'), 1);
  assert.strictEqual(manager.getWatches('u1')[0].targetPrice, 15);
});

test('addWatch enforces the per-user cap', async () => {
  const { manager } = makeManager({ maxWatches: 1 });

  await manager.addWatch({ userId: 'u1', appId: '1091500' });
  const result = await manager.addWatch({ userId: 'u1', appId: '730' });

  assert.strictEqual(result.error, 'limit');
  assert.strictEqual(result.limit, 1);
  assert.strictEqual(manager.getWatchCount('u1'), 1);
});

test('poll notifies once on a price drop and dedupes the same price', async () => {
  const { manager, sent } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500' });

  manager.fetcher = async (appId) =>
    makeInfo(appId, { final: 29.99, initial: 59.99, discountPercent: 50 });

  const first = await manager.poll();
  assert.strictEqual(first.notified, 1);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].previousPrice, 59.99);
  assert.strictEqual(sent[0].price.final, 29.99);
  assert.strictEqual(sent[0].watch.appId, '1091500');

  const second = await manager.poll();
  assert.strictEqual(second.notified, 0);
  assert.strictEqual(sent.length, 1, 'the same price is not announced twice');
});

test('poll alerts at the target and on every further drop', async () => {
  const { manager, sent } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500', targetPrice: 20 });

  manager.fetcher = async (appId) => makeInfo(appId, { final: 19.99, initial: 59.99 });
  await manager.poll();
  assert.strictEqual(sent.length, 1, 'target crossing alerts');

  manager.fetcher = async (appId) => makeInfo(appId, { final: 14.99, initial: 59.99 });
  await manager.poll();
  assert.strictEqual(sent.length, 2, 'a further drop alerts again');

  manager.fetcher = async (appId) => makeInfo(appId, { final: 14.99, initial: 59.99 });
  await manager.poll();
  assert.strictEqual(sent.length, 2, 'the same price stays quiet');
});

test('a failed delivery keeps the alert pending for the next poll', async () => {
  let deliver = false;
  const sent = [];
  const { manager } = makeManager({
    notifier: async (payload) => {
      sent.push(payload);
      return deliver;
    },
  });

  await manager.addWatch({ userId: 'u1', appId: '1091500' });
  manager.fetcher = async (appId) => makeInfo(appId, { final: 29.99, initial: 59.99 });

  const first = await manager.poll();
  assert.strictEqual(first.notified, 0);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(
    manager.getWatches('u1')[0].lastPrice,
    59.99,
    'the baseline is restored so the drop is retried'
  );

  deliver = true;
  const second = await manager.poll();
  assert.strictEqual(second.notified, 1);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(manager.getWatches('u1')[0].lastPrice, 29.99);
});

test('a currency change resets the baseline without alerting', async () => {
  const { manager, sent } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500' });

  manager.fetcher = async (appId) =>
    makeInfo(appId, { final: 39.99, currency: 'USD', initial: 59.99 });

  const result = await manager.poll();

  assert.strictEqual(result.notified, 0);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(manager.getWatches('u1')[0].currency, 'USD');
  assert.strictEqual(manager.getWatches('u1')[0].lastPrice, 39.99);
});

test('a failing app backs off instead of retrying every poll', async () => {
  const { manager, advance } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500' });

  let calls = 0;
  manager.fetcher = async () => {
    calls++;
    throw new Error('HTTP 403');
  };

  const first = await manager.poll();
  assert.strictEqual(first.failed, 1);
  assert.strictEqual(calls, 1);

  await manager.poll();
  assert.strictEqual(calls, 1, 'the app is cooling down');

  advance(31 * 60 * 1000);
  await manager.poll();
  assert.strictEqual(calls, 2, 'the retry happens after the backoff');
});

test('removeWatch accepts an app id or a 1-based list index', async () => {
  const { manager } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500' });
  await manager.addWatch({ userId: 'u1', appId: '730' });

  const byId = await manager.removeWatch('u1', '1091500');
  assert.strictEqual(byId.appId, '1091500');

  const byIndex = await manager.removeWatch('u1', '1');
  assert.strictEqual(byIndex.appId, '730');
  assert.strictEqual(manager.getWatchCount('u1'), 0);
});

test('watches survive a reload from disk', async () => {
  const { manager, dataFile } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500', targetPrice: 20 });

  const reloaded = new SteamWishlistManager({
    dataFile,
    fetcher: async (appId) => makeInfo(appId),
    logger: { log() {}, warn() {}, error() {} },
  });
  await reloaded.load();

  assert.strictEqual(reloaded.getWatchCount('u1'), 1);
  assert.strictEqual(reloaded.getWatches('u1')[0].targetPrice, 20);
});

test('refreshUser updates prices without sending an alert', async () => {
  const { manager, sent } = makeManager();
  await manager.addWatch({ userId: 'u1', appId: '1091500' });

  manager.fetcher = async (appId) => makeInfo(appId, { final: 39.99, initial: 59.99 });
  const results = await manager.refreshUser('u1');

  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].previousPrice, 59.99);
  assert.strictEqual(results[0].price.final, 39.99);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(manager.getWatches('u1')[0].lastPrice, 39.99);
  assert.strictEqual(manager.getWatches('u1')[0].lastNotifiedPrice, 39.99);
});

test('searchApps maps store search results', async () => {
  const results = await searchApps('cyberpunk', {
    fetchJson: async () => ({
      items: [
        {
          id: 1091500,
          name: 'Cyberpunk 2077',
          price: { currency: 'EUR', initial: 5999, final: 2999 },
        },
      ],
    }),
  });

  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].appId, '1091500');
  assert.strictEqual(results[0].price.final, 29.99);
  assert.strictEqual(results[0].price.discountPercent, 50);
});

test('watch is a utility prefix command with the documented subcommands', () => {
  const command = require('../commands/utility/watch');

  assert.strictEqual(command.name, 'watch');
  assert.strictEqual(command.category, 'utility');
  assert.ok(command.aliases.includes('wishlist'));
  assert.ok(command.usage.includes('!watch add'));
  assert.ok(command.usage.includes('!watch check'));
});

queue.then(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
  console.log(`${'='.repeat(50)}`);
  if (failed > 0) process.exit(1);
});

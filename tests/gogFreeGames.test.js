/**
 * GOG free games: the giveaway parser reads the store state GOG embeds in its
 * homepage, the catalogue normalizer drops demos, and the alerts manager posts a
 * giveaway exactly once — retrying instead of consuming it when the send fails.
 * Network and Discord are stubbed.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const os = require('os');

const {
  parseGiveawayFromHomepage,
  selectFreeGames,
  isDemoTitle,
  buildGiveawayKey,
  StoreChangedError,
} = require('../utils/gog/gogFreeGames');
const { GogFreeGamesManager } = require('../utils/gog/gogFreeGamesManager');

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

// ── fixtures ────────────────────────────────────────────────────────────────

const GIVEAWAY_SECTION_ID = '5fc1d634-cb15-4288-a390-3d4da7d981b6';
const QUERY = '?countryCode=SK&locale=en-US&currencyCode=EUR';
const PRODUCT = {
  id: '1979865595',
  title: 'Dead Age 2',
  slug: 'dead_age_2',
  coverHorizontal: 'https://images.gog-statics.com/11df9d69.png',
};
const LIVE_END = '2026-11-30T16:00:59.000+02:00';
const BEFORE_END = new Date('2026-11-30T08:00:00Z');

function homepage(sections, extra = {}) {
  const state = {
    consulConfig: { salesManagoTracking: true },
    [`sections.gog/v1/pages/2f${QUERY}`]: {
      status: 200,
      body: { config: { pageUrl: '/' }, sections },
    },
    ...extra,
  };
  return `<html><body><giveaway></giveaway><script id="gogcom-store-state" type="application/json">${JSON.stringify(
    state
  )}</script></body></html>`;
}

function giveawayHomepage(properties) {
  return homepage(
    [
      { sectionId: 'other', sectionType: 'PRODUCTS_SECTION' },
      { sectionId: GIVEAWAY_SECTION_ID, sectionType: 'GIVEAWAY_SECTION' },
    ],
    {
      [`sections.gog/v1/pages/2f/sections/${GIVEAWAY_SECTION_ID}${QUERY}`]: {
        status: 200,
        body: { properties },
      },
    }
  );
}

const LIVE_GIVEAWAY = {
  slug: 'dead_age_2',
  title: 'Dead Age 2',
  url: 'https://www.gog.com/en/game/dead_age_2',
  imageUrl: PRODUCT.coverHorizontal,
  endDate: '2026-11-30T14:00:59.000Z',
};

// ── parser ──────────────────────────────────────────────────────────────────

test('reads the running giveaway out of the homepage store state', () => {
  const giveaway = parseGiveawayFromHomepage(
    giveawayHomepage({ endDate: LIVE_END, product: PRODUCT }),
    BEFORE_END
  );

  assert.deepStrictEqual(giveaway, LIVE_GIVEAWAY);
});

test('returns null when the homepage has no giveaway section', () => {
  const html = homepage([{ sectionId: 'other', sectionType: 'PRODUCTS_SECTION' }]);
  assert.strictEqual(parseGiveawayFromHomepage(html, BEFORE_END), null);
});

test('returns null when the giveaway section carries no product', () => {
  const html = giveawayHomepage({ endDate: LIVE_END });
  assert.strictEqual(parseGiveawayFromHomepage(html, BEFORE_END), null);
});

test('returns null once the giveaway has ended', () => {
  const html = giveawayHomepage({ endDate: LIVE_END, product: PRODUCT });
  assert.strictEqual(parseGiveawayFromHomepage(html, new Date('2026-11-30T14:01:00Z')), null);
});

test('keeps a giveaway without an end date', () => {
  const giveaway = parseGiveawayFromHomepage(giveawayHomepage({ product: PRODUCT }), BEFORE_END);
  assert.strictEqual(giveaway.title, 'Dead Age 2');
  assert.strictEqual(giveaway.endDate, null);
});

test('names the game from its slug when the product has no title', () => {
  const product = { ...PRODUCT, title: '' };
  const giveaway = parseGiveawayFromHomepage(
    giveawayHomepage({ product, endDate: LIVE_END }),
    BEFORE_END
  );
  assert.strictEqual(giveaway.title, 'Dead Age 2');
});

test('throws StoreChangedError when the homepage has no store state', () => {
  assert.throws(() => parseGiveawayFromHomepage('<html></html>', BEFORE_END), StoreChangedError);
});

test('throws StoreChangedError when a listed giveaway section has no data', () => {
  const html = homepage([{ sectionId: GIVEAWAY_SECTION_ID, sectionType: 'GIVEAWAY_SECTION' }]);
  assert.throws(() => parseGiveawayFromHomepage(html, BEFORE_END), StoreChangedError);
});

// ── catalogue ───────────────────────────────────────────────────────────────

test('drops demos from the free catalogue and keeps real links', () => {
  assert.strictEqual(isDemoTitle('Office Party Tech Demo'), true);
  assert.strictEqual(isDemoTitle('Demolition Inc.'), false);

  const listing = selectFreeGames({
    productCount: 440,
    products: [
      {
        id: '1',
        title: 'Painkiller RTX',
        slug: 'painkiller_rtx',
        storeLink: 'https://www.gog.com/en/game/painkiller_rtx',
        coverHorizontal: 'https://images.gog-statics.com/a.png',
        price: { finalMoney: { amount: '0.00' } },
      },
      { id: '2', title: 'Rustwater Demo', slug: 'rustwater_demo', storeLink: '/en/game/x' },
      {
        id: '3',
        title: 'Knytt Classic',
        slug: 'knytt_classic',
        storeLink: '/en/game/knytt_classic',
      },
      { id: '1', title: 'Painkiller RTX', slug: 'painkiller_rtx' },
    ],
  });

  assert.strictEqual(listing.total, 440);
  assert.deepStrictEqual(
    listing.games.map((game) => game.title),
    ['Painkiller RTX', 'Knytt Classic']
  );
  assert.strictEqual(listing.games[1].url, 'https://www.gog.com/en/game/knytt_classic');
});

test('a giveaway key re-announces a re-run but ignores end-date jitter', () => {
  assert.strictEqual(
    buildGiveawayKey({ slug: 'dead_age_2', endDate: '2026-11-30T14:00:59.000Z' }),
    buildGiveawayKey({ slug: 'dead_age_2', endDate: '2026-11-30T14:00:59.000Z' })
  );
  assert.notStrictEqual(
    buildGiveawayKey({ slug: 'dead_age_2', endDate: '2026-11-30T14:00:59.000Z' }),
    buildGiveawayKey({ slug: 'dead_age_2', endDate: '2027-01-05T14:00:00.000Z' })
  );
});

// ── manager ─────────────────────────────────────────────────────────────────

function makeManager({ giveaway = LIVE_GIVEAWAY, config, featureEnabled = true } = {}) {
  const manager = new GogFreeGamesManager({
    dataFile: path.join(os.tmpdir(), `gog-alerts-test-${process.pid}.json`),
    giveawayFetcher: async () => giveaway,
  });

  const sent = [];
  manager.sent = sent;
  manager.fakeChannel = {
    id: 'chan-1',
    isTextBased: () => true,
    send: async (payload) => {
      if (manager.failNextSend) {
        manager.failNextSend = false;
        throw new Error('Missing Permissions');
      }
      sent.push(payload);
      return { id: `msg-${sent.length}` };
    },
  };

  manager.client = { channels: { cache: new Map([['chan-1', manager.fakeChannel]]) } };
  manager.isFeatureEnabled = () => featureEnabled;
  manager.save = async () => {};
  manager.data = {
    guilds: {
      'guild-1': config || {
        channelId: 'chan-1',
        announcedGiveaways: [],
        lastCheckedAt: null,
      },
    },
  };

  return manager;
}

test('posts a running giveaway once and never repeats it', async () => {
  const manager = makeManager();

  await manager.poll();
  assert.strictEqual(manager.sent.length, 1);
  assert.ok(
    manager.data.guilds['guild-1'].announcedGiveaways.includes(
      'dead_age_2:2026-11-30T14:00:59.000Z'
    )
  );
  assert.strictEqual(manager.sent[0].embeds[0].data.title, '🎁 GOG giveaway: Dead Age 2');

  await manager.poll();
  assert.strictEqual(manager.sent.length, 1, 'the same giveaway was posted twice');
});

test('a failed send stays unannounced and is retried on the next poll', async () => {
  const manager = makeManager();
  manager.failNextSend = true;

  await manager.poll();
  assert.strictEqual(manager.sent.length, 0);
  assert.deepStrictEqual(manager.data.guilds['guild-1'].announcedGiveaways, []);

  await manager.poll();
  assert.strictEqual(manager.sent.length, 1, 'the retry never happened');
});

test('enabling the alerts seeds the running giveaway instead of dumping it', async () => {
  const manager = makeManager();
  manager.data = { guilds: {} };

  const giveaway = await manager.enableAlerts('guild-1', 'chan-1');
  assert.strictEqual(giveaway.slug, 'dead_age_2');
  assert.deepStrictEqual(manager.data.guilds['guild-1'].announcedGiveaways, [
    'dead_age_2:2026-11-30T14:00:59.000Z',
  ]);

  await manager.poll();
  assert.strictEqual(manager.sent.length, 0, 'setup posted the already-running giveaway');
});

test('the feature flag and a missing giveaway both silence the poll', async () => {
  const disabled = makeManager({ featureEnabled: false });
  await disabled.poll();
  assert.strictEqual(disabled.sent.length, 0);

  const empty = makeManager({ giveaway: null });
  await empty.poll();
  assert.strictEqual(empty.sent.length, 0);
  assert.ok(empty.data.guilds['guild-1'].lastCheckedAt, 'lastCheckedAt was not updated');
});

test('a guild without a channel is skipped', async () => {
  const manager = makeManager({ config: { channelId: null } });
  await manager.poll();
  assert.strictEqual(manager.sent.length, 0);
});

// ── report ──────────────────────────────────────────────────────────────────

queue.then(() => {
  console.log(`\nGOG free games: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});

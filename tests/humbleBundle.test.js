/**
 * Humble Bundle parsing: RSC payload decoding, bundlePage extraction, remaining
 * time formatting and ordering. No network calls.
 */

'use strict';

const assert = require('assert');
const hb = require('../utils/bundles/humbleBundle');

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

/** Build a page that mimics React's streamed RSC payload. */
function buildPage(chunks) {
  return chunks
    .map((chunk) => `<script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`)
    .join('');
}

const bundlePage = {
  id: 'a8d0b76d-9453-443f-9360-db5d880887bf',
  slug: 'demo-bundle',
  title: 'Demo "Bundle" {with braces}',
  bundleType: 'games',
  headline: 'Homestead from your couch',
  endDate: '2026-11-27T05:00:00.000Z',
  startDate: '2026-11-05T21:00:00.000Z',
  keyExpirationDate: '2027-05-26T20:00:00.000Z',
  value: { amount: 178, currencyCode: 'USD' },
  tiers: [{ name: 'Tier 1', items: [{ title: 'Game A' }] }],
  logoImageUrl: 'https://hb.imgix.net/logo.png',
  thumbnailImageUrl: 'https://hb.imgix.net/banner.jpg',
};

const bundleHtml = buildPage([
  'prefix text ',
  `"bundlePage":${JSON.stringify(bundlePage)}`,
  ',trailing text',
]);

// ============================================================
console.log('\n=== RSC payload ===');
// ============================================================

test('decodeNextPayload joins streamed chunks in order', () => {
  const html = buildPage(['alpha', 'beta', 'gamma']);
  assert.strictEqual(hb.decodeNextPayload(html), 'alphabetagamma');
});

test('decodeNextPayload survives malformed chunks', () => {
  const html = `<script>self.__next_f.push([1,"ok"])</script><script>self.__next_f.push(not-json)</script>`;
  assert.strictEqual(hb.decodeNextPayload(html), 'ok');
});

test('decodeNextPayload returns empty string for plain HTML', () => {
  assert.strictEqual(hb.decodeNextPayload('<html><body>nothing</body></html>'), '');
});

test('parseJsonObjectAt stops at the matching brace and ignores braces in strings', () => {
  const text = 'junk{"a":{"b":"}{\\""},"c":[1,2]}tail';
  const start = text.indexOf('{');
  const parsed = hb.parseJsonObjectAt(text, start);

  assert.deepStrictEqual(parsed, { a: { b: '}{"' }, c: [1, 2] });
});

test('parseJsonObjectAt returns null for truncated objects', () => {
  assert.strictEqual(hb.parseJsonObjectAt('{"a":1', 0), null);
  assert.strictEqual(hb.parseJsonObjectAt('not json', 0), null);
});

// ============================================================
console.log('\n=== Bundle page extraction ===');
// ============================================================

test('extractBundlePage returns the full bundle object', () => {
  const page = hb.extractBundlePage(bundleHtml);

  assert.ok(page, 'bundle page found');
  assert.strictEqual(page.slug, 'demo-bundle');
  assert.strictEqual(page.title, bundlePage.title);
  assert.strictEqual(page.endDate, bundlePage.endDate);
  assert.deepStrictEqual(page.value, { amount: 178, currencyCode: 'USD' });
  assert.deepStrictEqual(page.tiers, bundlePage.tiers);
});

test('extractBundlePage returns null when the marker is missing', () => {
  assert.strictEqual(hb.extractBundlePage(buildPage(['"somethingElse":{}'])), null);
});

// ============================================================
console.log('\n=== Listing slugs ===');
// ============================================================

test('extractBundleSlugs dedupes and keeps only the requested type', () => {
  const html = `
    <a href="/games/horror-trifectas">x</a>
    <a href="/games/horror-trifectas">duplicate</a>
    <a href="/books/some-book">y</a>
    <a href="/games/Resident-Evil-Biohazard">mixed case</a>
  `;

  assert.deepStrictEqual(hb.extractBundleSlugs(html, 'games'), [
    'horror-trifectas',
    'resident-evil-biohazard',
  ]);
  assert.deepStrictEqual(hb.extractBundleSlugs(html, 'books'), ['some-book']);
  assert.deepStrictEqual(hb.extractBundleSlugs(html, 'software'), []);
});

// ============================================================
console.log('\n=== Remaining time ===');
// ============================================================

test('formatRemaining renders days, hours and minutes', () => {
  const minute = 60 * 1000;
  const hour = 60 * minute;

  assert.strictEqual(hb.formatRemaining(9 * hour + 24 * minute), '9h 24m');
  assert.strictEqual(hb.formatRemaining(2 * 24 * hour + 9 * hour), '2d 9h');
  assert.strictEqual(hb.formatRemaining(45 * minute), '45m');
  assert.strictEqual(hb.formatRemaining(0), 'ended');
  assert.strictEqual(hb.formatRemaining(-1000), 'ended');
});

// ============================================================
console.log('\n=== Normalization and ordering ===');
// ============================================================

test('normalizeBundle maps dates, url and value', () => {
  const bundle = hb.normalizeBundle(bundlePage, 'games');

  assert.strictEqual(bundle.slug, 'demo-bundle');
  assert.strictEqual(bundle.url, 'https://www.humblebundle.com/games/demo-bundle');
  assert.strictEqual(bundle.endDate.toISOString(), '2026-11-27T05:00:00.000Z');
  assert.deepStrictEqual(bundle.value, { amount: 178, currency: 'USD' });
  assert.strictEqual(typeof bundle.remainingMs, 'number');
  assert.strictEqual(bundle.image, 'https://hb.imgix.net/banner.jpg');
  assert.strictEqual(bundle.logo, 'https://hb.imgix.net/logo.png');
});

test('normalizeBundle marks ended bundles and tolerates bad dates', () => {
  const ended = hb.normalizeBundle({ slug: 'old', endDate: '2020-01-01T00:00:00.000Z' }, 'games');
  assert.strictEqual(ended.ended, true);
  assert.strictEqual(ended.remainingMs < 0, true);

  const broken = hb.normalizeBundle({ slug: 'broken', endDate: 'not-a-date' }, 'games');
  assert.strictEqual(broken.endDate, null);
  assert.strictEqual(broken.remainingMs, null);
  assert.strictEqual(broken.ended, false);
});

test('normalizeBundle extracts tier prices and per-game MSRP', () => {
  const page = {
    slug: 'priced',
    title: 'Priced Bundle',
    endDate: '2026-11-27T05:00:00.000Z',
    value: { amount: 59.97, currencyCode: 'USD' },
    totalItems: 3,
    tiers: [
      {
        id: '1',
        price: { amount: 13.89, currencyCode: 'EUR' },
        bundleItems: [
          { title: 'Game A', msrp: { amount: 19.99, currencyCode: 'USD' } },
          { title: 'Game B', msrp: { amount: 9.99, currencyCode: 'USD' } },
        ],
      },
      {
        id: '2',
        price: { amount: 23.15, currencyCode: 'EUR' },
        bundleItems: [
          { title: 'Game C', msrp: { amount: 29.99, currencyCode: 'USD' } },
          undefined,
          undefined,
        ],
      },
    ],
  };

  const bundle = hb.normalizeBundle(page, 'games');

  assert.strictEqual(bundle.tiers.length, 2);
  assert.strictEqual(bundle.tiers[0].cumulativeItems.length, 2);
  assert.strictEqual(bundle.tiers[1].cumulativeItems.length, 3);
  assert.deepStrictEqual(bundle.tiers[0].price, { amount: 13.89, currency: 'EUR' });
  assert.strictEqual(bundle.items.length, 3);
  assert.deepStrictEqual(bundle.items[2].msrp, { amount: 29.99, currency: 'USD' });
  assert.strictEqual(bundle.totalItems, 3);
});

test('buildBundleEmbed lists tier prices and every game price', () => {
  const bundle = {
    slug: 'priced',
    title: 'Priced Bundle',
    url: 'https://www.humblebundle.com/games/priced',
    type: 'games',
    endDate: new Date(Date.now() + 3600000),
    remainingMs: 3600000,
    value: { amount: 59.97, currency: 'USD' },
    tiers: [
      {
        name: 'Tier 1',
        price: { amount: 13.89, currency: 'EUR' },
        cumulativeItems: [
          { title: 'Game A', msrp: { amount: 19.99, currency: 'USD' } },
          { title: 'Game B', msrp: { amount: 9.99, currency: 'USD' } },
        ],
      },
      {
        name: 'Tier 2',
        price: { amount: 23.15, currency: 'EUR' },
        cumulativeItems: [
          { title: 'Game A', msrp: { amount: 19.99, currency: 'USD' } },
          { title: 'Game B', msrp: { amount: 9.99, currency: 'USD' } },
          { title: 'Game C', msrp: { amount: 29.99, currency: 'USD' } },
        ],
      },
    ],
    items: [
      { title: 'Game A', msrp: { amount: 19.99, currency: 'USD' } },
      { title: 'Game B', msrp: { amount: 9.99, currency: 'USD' } },
      { title: 'Game C', msrp: { amount: 29.99, currency: 'USD' } },
    ],
  };

  const embed = hb.buildBundleEmbed(bundle).data;
  const fields = embed.fields.map((field) => ({ name: field.name, value: field.value }));

  assert.strictEqual(fields[0].name, '💳 Bundle prices');
  assert.ok(fields[0].value.includes('€13.89'));
  assert.ok(fields[0].value.includes('€23.15'));
  assert.ok(fields[1].name.includes('Games & prices'));
  assert.ok(fields[1].value.includes('Game A — MSRP **$19.99**'));
  assert.ok(fields[1].value.includes('Game C — MSRP **$29.99**'));
});

test('buildDigestPayloads compact mode keeps every bundle and game price', () => {
  const bundle = {
    slug: 'priced',
    title: 'Priced Bundle',
    url: 'https://www.humblebundle.com/games/priced',
    type: 'games',
    endDate: new Date(Date.now() + 3600000),
    remainingMs: 3600000,
    tiers: [{ name: 'Tier 1', price: { amount: 13.89, currency: 'EUR' }, cumulativeItems: [] }],
    items: [
      { title: 'Game A', msrp: { amount: 19.99, currency: 'USD' } },
      { title: 'Game B', msrp: { amount: 9.99, currency: 'USD' } },
    ],
  };

  const payloads = hb.buildDigestPayloads([bundle], {
    types: ['games'],
    fetchedAt: new Date().toISOString(),
    compact: true,
  });
  const field = payloads[0].embeds[0].data.fields[0];

  assert.strictEqual(payloads.length, 1);
  assert.ok(field.name.includes('Priced Bundle'));
  assert.ok(field.value.includes('€13.89'));
  assert.ok(field.value.includes('Game A ($19.99)'));
  assert.ok(field.value.includes('Game B ($9.99)'));
});

test('sortBundles puts the soonest-ending first and ended ones last', () => {
  const now = Date.now();
  const make = (slug, days, ended = false) => ({
    slug,
    ended,
    endDate: new Date(now + days * 86400000),
  });

  const sorted = hb.sortBundles([make('far', 10), make('gone', -1, true), make('soon', 1)]);

  assert.deepStrictEqual(
    sorted.map((bundle) => bundle.slug),
    ['soon', 'far', 'gone']
  );
});

// ============================================================
console.log('\n=== Command wiring ===');
// ============================================================

test('fitFields respects the field cap and the character budget', () => {
  const items = Array.from({ length: 40 }, (_, index) => ({ id: index }));
  const format = (item) => ({ name: `Bundle ${item.id}`, value: 'x'.repeat(100) });

  const capped = hb.fitFields(items, { maxFields: 25, charBudget: 100000, format });
  assert.strictEqual(capped.fields.length, 25);
  assert.strictEqual(capped.remaining, 15);

  const budgeted = hb.fitFields(items, { maxFields: 25, charBudget: 500, format });
  assert.ok(budgeted.fields.length < 25, 'budget cuts the list short');
  const used = budgeted.fields.reduce(
    (total, field) => total + field.name.length + field.value.length,
    0
  );
  assert.ok(used <= 500, `used ${used} chars`);
  assert.strictEqual(budgeted.remaining, 40 - budgeted.fields.length);
});

test('progressBar fills proportionally and keeps a sliver when time is short', () => {
  assert.strictEqual(hb.progressBar(0.5), '████░░░░');
  assert.strictEqual(hb.progressBar(1), '████████');
  assert.strictEqual(hb.progressBar(0), '░░░░░░░░');
  assert.strictEqual(hb.progressBar(0.02), '█░░░░░░░', 'one segment stays lit');
  assert.strictEqual(hb.progressBar(2), '████████', 'clamped to full');
  assert.strictEqual(hb.progressBar(Number.NaN), '░░░░░░░░');
});

test('timeFraction measures the remaining time against a one-week horizon', () => {
  assert.ok(Math.abs(hb.timeFraction({ remainingMs: 3.5 * 86400000 }) - 0.5) < 0.01);
  assert.strictEqual(hb.timeFraction({ remainingMs: 30 * 86400000 }), 1, 'clamped to a full bar');
  assert.strictEqual(hb.timeFraction({ remainingMs: -1 }), 0);
  assert.strictEqual(hb.timeFraction({}), 0);
});

test('paginate splits into pages and always returns one page', () => {
  const items = Array.from({ length: 12 }, (_, index) => index);

  assert.deepStrictEqual(
    hb.paginate(items, 5).map((page) => page.length),
    [5, 5, 2]
  );
  assert.deepStrictEqual(hb.paginate([], 5), [[]]);
  assert.strictEqual(hb.paginate(items, 0)[0].length, 1, 'perPage is clamped to at least 1');
});

test('buildBundleCard renders bar, headline, value and link', () => {
  const card = hb.buildBundleCard(
    {
      title: 'Resident Evil: Biohazard Unleashed',
      headline: 'Burst zombie skulls',
      url: 'https://www.humblebundle.com/games/resident-evil',
      endDate: new Date(Date.now() + 3 * 86400000),
      startDate: new Date(Date.now() - 11 * 86400000),
      remainingMs: 3 * 86400000,
      value: { amount: 390, currency: 'USD' },
    },
    0
  );

  assert.ok(card.name.startsWith('1. Resident Evil'), card.name);
  assert.ok(card.value.includes('**3d 0h** left'), card.value);
  assert.ok(card.value.includes('ends <t:'), card.value);
  assert.ok(card.value.includes('*Burst zombie skulls*'));
  assert.ok(card.value.includes('💵 390 USD worth'));
  assert.ok(card.value.includes('[Open bundle](https://www.humblebundle.com/games/resident-evil)'));
});

test('buildBundleCard flags bundles ending within 24h and ones without a date', () => {
  const soon = hb.buildBundleCard(
    {
      title: 'Horror Trifectas',
      url: 'https://x',
      endDate: new Date(Date.now() + 3600000),
      remainingMs: 3600000,
    },
    4
  );
  assert.ok(soon.name.startsWith('5. ⏰ Horror Trifectas'), soon.name);

  const undated = hb.buildBundleCard(
    { title: 'Evergreen', url: 'https://x', endDate: null, remainingMs: null },
    0
  );
  assert.ok(undated.value.includes('No end date announced'), undated.value);
});

test('buildBundleEmbed renders exactly one bundle per embed', () => {
  const bundle = {
    slug: 'alpha',
    title: 'Alpha Bundle',
    url: 'https://www.humblebundle.com/games/alpha',
    type: 'books',
    headline: 'Read more',
    image: 'https://hb.imgix.net/alpha.jpg',
    endDate: new Date(Date.now() + 5 * 3600000),
    remainingMs: 5 * 3600000,
    value: { amount: 120, currency: 'USD' },
  };

  const embed = hb.buildBundleEmbed(bundle, { index: 2 }).data;

  assert.strictEqual(embed.title, '3. ⏰ Alpha Bundle');
  assert.strictEqual(embed.url, bundle.url);
  assert.strictEqual(embed.color.toString(16), '1f6feb', 'books colour');
  assert.strictEqual(embed.image.url, bundle.image);
  assert.strictEqual(embed.thumbnail, undefined, 'no logo in this fixture');
  assert.strictEqual(embed.fields, undefined, 'no fields — one bundle per embed');
  assert.ok(embed.description.includes('**5h 0m** left'));
  assert.ok(embed.description.includes('ends <t:'));
  assert.ok(embed.description.includes('💵 120 USD worth'));
  assert.ok(embed.description.includes('[Open bundle](https://www.humblebundle.com/games/alpha)'));
});

test('buildBundleEmbed supports a custom title and skips images when missing', () => {
  const embed = hb.buildBundleEmbed(
    {
      title: 'Beta',
      url: 'https://x',
      type: 'games',
      remainingMs: null,
      endDate: null,
      image: null,
    },
    { titleOverride: '🎁 New games bundle: Beta' }
  ).data;

  assert.strictEqual(embed.title, '🎁 New games bundle: Beta');
  assert.strictEqual(embed.image, undefined);
  assert.strictEqual(embed.thumbnail, undefined);
  assert.ok(embed.description.includes('No end date announced'));
});

test('buildBundleEmbed uses the wide banner as the embed image', () => {
  const embed = hb.buildBundleEmbed({
    title: 'Gamma',
    url: 'https://x',
    type: 'games',
    remainingMs: null,
    endDate: null,
    image: 'https://hb.imgix.net/banner.jpg',
    logo: 'https://hb.imgix.net/logo.png',
  }).data;

  assert.strictEqual(embed.image.url, 'https://hb.imgix.net/banner.jpg');
  assert.strictEqual(embed.thumbnail, undefined, 'wide logo is not cropped into a thumbnail');
});

test('buildBundleEmbed falls back to the logo thumbnail when the banner is missing', () => {
  const embed = hb.buildBundleEmbed({
    title: 'Delta',
    url: 'https://x',
    type: 'games',
    remainingMs: null,
    endDate: null,
    image: null,
    logo: 'https://hb.imgix.net/logo.png',
  }).data;

  assert.strictEqual(embed.image, undefined);
  assert.strictEqual(embed.thumbnail.url, 'https://hb.imgix.net/logo.png');
});

test('chunkEmbeds packs messages Discord will accept', () => {
  const embed = (n) => ({ data: { title: `e${n}`, description: 'x'.repeat(200) } });

  const many = Array.from({ length: 25 }, (_, index) => embed(index));
  assert.deepStrictEqual(
    hb.chunkEmbeds(many).map((chunk) => chunk.length),
    [10, 10, 5]
  );

  const big = Array.from({ length: 12 }, () => ({ data: { description: 'x'.repeat(1400) } }));
  const chunks = hb.chunkEmbeds(big);
  assert.ok(chunks.length > 2, 'character budget splits further than the 10-embed cap');
  for (const chunk of chunks) {
    const chars = chunk.reduce((total, item) => total + JSON.stringify(item.data).length, 0);
    assert.ok(chars <= 5500, `chunk used ${chars} chars`);
  }

  assert.deepStrictEqual(hb.chunkEmbeds([]), [[]]);
});

test('buildPayloads sends every bundle without pages', () => {
  const command = require('../commands/utility/humblebundle');
  const now = Date.now();
  const bundles = Array.from({ length: 14 }, (_, index) => ({
    slug: `b${index}`,
    title: `Bundle ${index}`,
    url: `https://www.humblebundle.com/games/b${index}`,
    type: 'games',
    headline: 'headline',
    image: null,
    endDate: new Date(now + (index + 1) * 3600000),
    remainingMs: (index + 1) * 3600000,
    value: { amount: 100, currency: 'USD' },
  }));

  const payloads = command.buildPayloads({
    types: ['games'],
    force: false,
    result: { bundles, fetchedAt: new Date(now).toISOString(), failed: [] },
  });

  assert.strictEqual(payloads.length, 2, '14 bundles fit in two messages');
  assert.strictEqual(payloads[0].embeds.length, 10);
  assert.strictEqual(payloads[1].embeds.length, 4);
  assert.ok(payloads[0].content.includes('**14** active'));
  assert.strictEqual(payloads[1].content, undefined, 'header only on the first message');

  // one bundle per embed, labelled with its type
  assert.strictEqual(payloads[0].embeds[0].data.author.name, '🎮 Game bundle');
  assert.strictEqual(payloads[0].embeds[0].data.fields, undefined);
});

test('buildPayloads labels book and software bundles', () => {
  const command = require('../commands/utility/humblebundle');
  const base = {
    url: 'https://x',
    headline: '',
    image: null,
    endDate: new Date(Date.now() + 3600000),
    remainingMs: 3600000,
    value: null,
  };

  const payloads = command.buildPayloads({
    types: ['games', 'books', 'software'],
    force: true,
    result: {
      bundles: [
        { ...base, slug: 'g', title: 'G', type: 'games' },
        { ...base, slug: 'b', title: 'B', type: 'books' },
        { ...base, slug: 's', title: 'S', type: 'software' },
      ],
      fetchedAt: new Date().toISOString(),
      failed: [],
    },
  });

  const labels = payloads[0].embeds.map((embed) => embed.data.author.name);
  assert.deepStrictEqual(labels, ['🎮 Game bundle', '📚 Book bundle', '💻 Software bundle']);
});

test('command exposes name, aliases and usage', () => {
  const command = require('../commands/utility/humblebundle');

  assert.strictEqual(command.name, 'humblebundle');
  assert.ok(command.aliases.includes('humble'));
  assert.ok(command.usage.includes('!humblebundle'));
  assert.strictEqual(typeof command.execute, 'function');
});

test('slash command exposes browse, alerts, status, off and digest', () => {
  const command = require('../slashCommands/utility/humblebundle');
  const json = command.data.toJSON();

  assert.strictEqual(json.name, 'humblebundle');
  assert.deepStrictEqual(
    json.options.map((option) => option.name),
    ['browse', 'alerts', 'status', 'off', 'digest']
  );

  const browse = json.options.find((option) => option.name === 'browse');
  const type = browse.options.find((option) => option.name === 'type');
  assert.deepStrictEqual(
    type.choices.map((choice) => choice.value),
    ['games', 'books', 'software', 'all']
  );

  const alerts = json.options.find((option) => option.name === 'alerts');
  const channel = alerts.options.find((option) => option.name === 'channel');
  assert.strictEqual(channel.required, true);
  assert.strictEqual(typeof command.execute, 'function');
});

test('admins force a refresh, everyone else is served the cache', () => {
  const command = require('../commands/utility/humblebundle');
  const admin = { member: { permissions: { has: () => true } } };
  const member = { member: { permissions: { has: () => false } } };

  assert.strictEqual(command.shouldForceRefresh(admin, false), true);
  assert.strictEqual(command.shouldForceRefresh(member, false), false);
  assert.strictEqual(command.shouldForceRefresh({}, false), false, 'no member object');
  assert.strictEqual(command.shouldForceRefresh(member, true), true, 'explicit refresh');
});

test('forced refreshes keep a one-minute floor', () => {
  assert.strictEqual(hb.MIN_FORCE_INTERVAL_MS, 60 * 1000);
});

test('command rejects an unknown bundle type without fetching', async () => {
  const command = require('../commands/utility/humblebundle');
  let replyText = null;

  await command.execute({ reply: async (payload) => (replyText = payload) }, ['nonsense']);

  assert.ok(replyText.includes('Unknown bundle type'), replyText);
});

queue.then(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
  console.log(`${'='.repeat(50)}`);
  if (failed > 0) process.exit(1);
});

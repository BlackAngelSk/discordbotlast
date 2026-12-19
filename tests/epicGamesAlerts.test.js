/**
 * Epic Games alerts: a free game is announced once, whenever it appears; a failed send is
 * retried on the next poll instead of being consumed; enabling the alerts seeds whatever is
 * already free. Network and Discord are stubbed.
 */

'use strict';

const assert = require('assert');

const alertsModule = require('../utils/steam/epicGamesAlertsManager');
const { EpicGamesAlertsManager, offerAnnounceKey } = alertsModule;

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

function makeOffer(id, title, { startOffset = -HOUR, endOffset = 23 * HOUR } = {}) {
  return {
    id,
    title,
    url: `https://store.epicgames.com/en-US/p/${id}`,
    imageUrl: null,
    startDate: new Date(Date.now() + startOffset).toISOString(),
    endDate: new Date(Date.now() + endOffset).toISOString(),
  };
}

function snapshot(currentOffers, upcomingOffers = []) {
  return { fetchedAt: new Date().toISOString(), currentOffers, upcomingOffers };
}

function makeManager(config) {
  const manager = new EpicGameAlertsTestable();
  const sent = [];

  manager.fakeChannel = {
    id: 'chan-1',
    isTextBased: () => true,
    send: async (payload) => {
      sent.push(payload);
      return { id: `msg-${sent.length}` };
    },
  };

  manager.client = { channels: { cache: new Map([['chan-1', manager.fakeChannel]]) } };
  manager.isFeatureEnabled = () => true;
  manager.save = async () => {};
  manager.data = {
    guilds: {
      'guild-1': config || {
        channelId: 'chan-1',
        lastCurrentKey: 'seeded',
        lastUpcomingKey: '',
        announcedOffers: [],
      },
    },
  };

  return { manager, sent };
}

class EpicGameAlertsTestable extends EpicGamesAlertsManager {}

function embedTitle(payload) {
  return payload.embeds?.[0]?.data?.title || payload.embeds?.[0]?.title;
}

// A weekday-only gate used to mute these alerts; nothing here depends on the current day.
test('announces a never-posted free game', async () => {
  const { manager, sent } = makeManager();
  const offer = makeOffer('game-a', 'PlateUp!');

  manager.fetchSnapshot = async () => snapshot([offer]);
  await manager.poll();

  assert.strictEqual(sent.length, 2, 'one summary plus one game card');
  assert.match(embedTitle(sent[0]), /Free Game Available Now/);
  assert.match(embedTitle(sent[1]), /PlateUp!/);
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, [
    offerAnnounceKey(offer),
  ]);
});

test('does not re-announce an offer that was already posted', async () => {
  const { manager } = makeManager();
  const offer = makeOffer('game-a', 'PlateUp!');
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };

  manager.fetchSnapshot = async () => snapshot([offer]);
  await manager.poll();
  await manager.poll();
  await manager.poll();

  assert.strictEqual(sent.length, 2, 'still just the first announcement');
});

test('ignores end-date jitter on an announced offer', async () => {
  const { manager } = makeManager();
  const offer = makeOffer('game-a', 'PlateUp!');
  const jittered = { ...offer, endDate: new Date(Date.now() + 22 * HOUR).toISOString() };
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };

  manager.fetchSnapshot = async () => snapshot([offer]);
  await manager.poll();
  manager.fetchSnapshot = async () => snapshot([jittered]);
  await manager.poll();

  assert.strictEqual(sent.length, 2, 'a shifted end date is the same giveaway');
});

test('announces the next rotation', async () => {
  const { manager } = makeManager();
  const first = makeOffer('game-a', 'PlateUp!');
  const next = makeOffer('game-b', 'Mystery Game 4');
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };

  manager.fetchSnapshot = async () => snapshot([first]);
  await manager.poll();
  manager.fetchSnapshot = async () => snapshot([next]);
  await manager.poll();

  assert.strictEqual(sent.length, 4);
  assert.match(embedTitle(sent[3]), /Mystery Game 4/);
});

test('retries an offer whose send failed and does not consume it', async () => {
  const { manager } = makeManager();
  const offer = makeOffer('game-a', 'PlateUp!');
  let reject = true;
  const sent = [];

  manager.fakeChannel.send = async (payload) => {
    if (reject) throw new Error('Missing Permissions');
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };

  manager.fetchSnapshot = async () => snapshot([offer]);
  await manager.poll();

  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, []);

  reject = false;
  await manager.poll();

  assert.strictEqual(sent.length, 2, 'the announcement is retried on the next poll');
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, [
    offerAnnounceKey(offer),
  ]);
});

test('keeps delivered offers announced when a later card fails', async () => {
  const { manager } = makeManager();
  const first = makeOffer('game-a', 'Alpha');
  const second = makeOffer('game-b', 'Beta');
  const config = manager.getGuildConfig('guild-1');
  let failThirdMessage = true;
  const sent = [];

  manager.fakeChannel.send = async (payload) => {
    if (failThirdMessage && sent.length === 2) throw new Error('rate limited');
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };

  manager.fetchSnapshot = async () => snapshot([first, second]);
  await manager.poll();

  assert.deepStrictEqual(config.announcedOffers, [offerAnnounceKey(first)]);

  failThirdMessage = false;
  await manager.poll();

  assert.strictEqual(sent.length, 4, 'only the missed card is retried');
  assert.deepStrictEqual(config.announcedOffers, [
    offerAnnounceKey(first),
    offerAnnounceKey(second),
  ]);
});

test('skips guilds where the Epic alerts feature is off', async () => {
  const { manager } = makeManager();
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };
  manager.isFeatureEnabled = () => false;
  manager.fetchSnapshot = async () => snapshot([makeOffer('game-a', 'PlateUp!')]);

  await manager.poll();

  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, []);
});

test('seeds a first-seen config instead of dumping what is already free', async () => {
  const { manager } = makeManager({ channelId: 'chan-1' });
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };
  const offer = makeOffer('game-a', 'PlateUp!');
  manager.fetchSnapshot = async () => snapshot([offer]);

  await manager.poll();

  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, [
    offerAnnounceKey(offer),
  ]);
});

test('enableAlerts seeds the current offers', async () => {
  const { manager, sent } = makeManager();
  const offer = makeOffer('game-a', 'PlateUp!');
  manager.fetchSnapshot = async () => snapshot([offer]);

  await manager.enableAlerts('guild-1', 'chan-1');
  await manager.poll();

  assert.strictEqual(sent.length, 0, 'turning the alerts on does not re-post the current games');
  assert.deepStrictEqual(manager.getGuildConfig('guild-1').announcedOffers, [
    offerAnnounceKey(offer),
  ]);
});

test('keeps the alert pending when the channel is unusable', async () => {
  const { manager } = makeManager({ channelId: 'gone', lastCurrentKey: 'seeded' });
  const offer = makeOffer('game-a', 'PlateUp!');
  const sent = [];
  manager.fakeChannel.send = async (payload) => {
    sent.push(payload);
    return { id: `msg-${sent.length}` };
  };
  manager.client.channels.fetch = async () => {
    throw new Error('Unknown Channel');
  };
  manager.fetchSnapshot = async () => snapshot([offer]);

  await manager.poll();

  assert.strictEqual(sent.length, 0);
  assert.ok(
    !(manager.getGuildConfig('guild-1').announcedOffers || []).includes(offerAnnounceKey(offer)),
    'nothing is recorded while the channel cannot be reached'
  );
});

queue.then(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
  console.log(`${'='.repeat(50)}`);
  if (failed > 0) process.exit(1);
});

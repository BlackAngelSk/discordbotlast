/**
 * Voice-channel status mirroring: formatting, the status endpoint,
 * permission handling and the 2-edits-per-10-minutes rate-limit clamp.
 */
'use strict';

const assert = require('assert');
const MusicQueue = require('../utils/music/MusicQueue');

const { buildChannelTopic, resolveChannelTopicIntervalMs } = MusicQueue;

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
    failed += 1;
  }
}

async function asyncTest(name, fn) {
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

function makeChannel({ canSetStatus = true } = {}) {
  const calls = [];
  const channel = {
    id: 'voice-1',
    name: 'Music',
    guild: { members: { me: { id: 'bot-1' } } },
    permissionsFor: () => ({ has: () => canSetStatus }),
  };

  const client = {
    channels: {
      cache: new Map([[channel.id, channel]]),
      fetch: async () => channel,
    },
    rest: {
      put: async (route, options) => {
        calls.push({ route, options });
      },
    },
  };

  channel.client = client;
  return { channel, client, calls };
}

function makeQueue(client) {
  const queue = new MusicQueue('guild-1', client);
  queue.voiceChannelId = 'voice-1';
  return queue;
}

(async () => {
  console.log('\n=== Music channel status ===');

  test('formats the playing status with duration, requester and queue size', () => {
    assert.strictEqual(
      buildChannelTopic(
        { title: 'Song Name', duration: '3:45', requester: 'User#0001' },
        2,
        'playing'
      ),
      '🎵 Song Name (3:45) • User#0001 • 2 queued'
    );
  });

  test('uses a pause icon when paused', () => {
    assert.strictEqual(buildChannelTopic({ title: 'Song Name' }, 0, 'paused'), '⏸️ Song Name');
  });

  test('formats numeric durations as m:ss / h:mm:ss', () => {
    assert.strictEqual(buildChannelTopic({ title: 'A', duration: 65 }), '🎵 A (1:05)');
    assert.strictEqual(buildChannelTopic({ title: 'B', duration: 3661 }), '🎵 B (1:01:01)');
  });

  test('collapses whitespace and caps the status at 500 characters', () => {
    const status = buildChannelTopic({ title: `  ${'x'.repeat(2000)}  ` });
    assert.ok(status.length <= 500);
    assert.ok(status.startsWith('🎵 xxx'));
  });

  test('clamps the edit interval to Discord-safe values', () => {
    const previous = process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS;
    process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS = '10';
    assert.strictEqual(resolveChannelTopicIntervalMs(), 60000);
    process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS = '60';
    assert.strictEqual(resolveChannelTopicIntervalMs(), 60000);
    process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS = '600';
    assert.strictEqual(resolveChannelTopicIntervalMs(), 600000);
    delete process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS;
    assert.strictEqual(resolveChannelTopicIntervalMs(), 120000);
    if (previous !== undefined) process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS = previous;
  });

  await asyncTest('PUTs the voice status and clears it after playback', async () => {
    const { client, calls } = makeChannel();
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name', duration: '3:45', requester: 'User#0001' };
    queue.songs = [{}, {}];

    await queue.applyChannelTopic({ type: 'song', state: 'playing' });

    assert.strictEqual(queue.channelTopicApplied, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].route, '/channels/voice-1/voice-status');
    assert.strictEqual(calls[0].options.body.status, '🎵 Song Name (3:45) • User#0001 • 2 queued');

    queue.currentSong = null;
    await queue.applyChannelTopic({ type: 'restore' });

    assert.strictEqual(queue.channelTopicApplied, false);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].options.body.status, null);
  });

  await asyncTest('does not clear a status it never set', async () => {
    const { client, calls } = makeChannel();
    const queue = makeQueue(client);

    queue.restoreChannelTopic();
    await queue.applyChannelTopic({ type: 'restore' });

    assert.strictEqual(calls.length, 0);
    assert.strictEqual(queue.pendingChannelTopic, null);
  });

  await asyncTest('does not clear a status for a pending song with no track', async () => {
    const { client, calls } = makeChannel();
    const queue = makeQueue(client);

    await queue.applyChannelTopic({ type: 'song', state: 'playing' });

    assert.strictEqual(calls.length, 0);
    assert.strictEqual(queue.channelTopicApplied, false);
  });

  await asyncTest('schedules the update without blocking playback', async () => {
    const { client, calls } = makeChannel();
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name' };

    queue.updateChannelTopic('playing');
    assert.strictEqual(calls.length, 0);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.strictEqual(calls.length, 1);
  });

  await asyncTest('does not re-PUT an unchanged status', async () => {
    const { client, calls } = makeChannel();
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name' };

    await queue.applyChannelTopic({ type: 'song', state: 'playing' });
    await queue.applyChannelTopic({ type: 'song', state: 'playing' });

    assert.strictEqual(calls.length, 1);
  });

  await asyncTest('requeues with a backoff on 429', async () => {
    const { client } = makeChannel();
    client.rest.put = async () => {
      const error = new Error('rate limited');
      error.code = 429;
      error.retryAfter = 1500;
      throw error;
    };
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name' };

    await queue.applyChannelTopic({ type: 'song', state: 'playing' });

    assert.ok(queue.pendingChannelTopic);
    assert.strictEqual(queue.pendingChannelTopic.immediate, false);
    assert.ok(queue.channelTopicNextAt > Date.now());
    assert.strictEqual(queue.channelTopicApplied, false);
  });

  await asyncTest('disables updates without Set Voice Channel Status', async () => {
    const { client, calls } = makeChannel({ canSetStatus: false });
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name' };

    await queue.applyChannelTopic({ type: 'song', state: 'playing' });

    assert.strictEqual(queue.channelTopicDisabled, true);
    assert.strictEqual(calls.length, 0);
  });

  test('MUSIC_CHANNEL_TOPIC_ENABLED=false disables all updates', () => {
    const previous = process.env.MUSIC_CHANNEL_TOPIC_ENABLED;
    process.env.MUSIC_CHANNEL_TOPIC_ENABLED = 'false';
    const { client } = makeChannel();
    const queue = makeQueue(client);
    queue.currentSong = { title: 'Song Name' };

    queue.updateChannelTopic('playing');

    assert.strictEqual(queue.pendingChannelTopic, null);
    assert.strictEqual(queue.channelTopicTimer, null);
    if (previous === undefined) delete process.env.MUSIC_CHANNEL_TOPIC_ENABLED;
    else process.env.MUSIC_CHANNEL_TOPIC_ENABLED = previous;
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();

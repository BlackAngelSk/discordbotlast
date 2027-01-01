/**
 * Live alerts must not consume an alert before Discord actually accepted it:
 * a failed/missing channel send leaves lastVideoId/lastLive untouched so the
 * next poll retries instead of losing the notification.
 */
'use strict';

const assert = require('assert');
const https = require('https');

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

function fakeHttps(body) {
  const original = https.request;
  https.request = (_url, _opts, cb) => {
    const res = {
      statusCode: 200,
      headers: {},
      on(event, handler) {
        if (event === 'data') handler(JSON.stringify(body));
        if (event === 'end') handler();
        return res;
      },
    };
    process.nextTick(() => cb(res));
    return {
      on() {},
      write() {},
      end() {},
      destroy() {},
    };
  };
  return () => {
    https.request = original;
  };
}

(async () => {
  const manager = require('../utils/status/liveAlertsManager');
  const originalClient = manager._client;
  const originalSave = manager.save;
  const originalToken = manager._getTwitchToken;
  const originalData = manager.data;

  try {
    manager.data = {};
    manager.save = async () => {};

    const ucId = 'UC' + 'a'.repeat(22);
    const rssXml =
      '<?xml version="1.0"?><feed><title>Test Channel</title>' +
      '<entry><yt:videoId>newvid123</yt:videoId><title>New Video</title></entry></feed>';

    await test('YouTube alert does not advance lastVideoId when the channel is missing', async () => {
      const restoreHttps = fakeHttps(rssXml);
      try {
        const entry = {
          channelId: ucId,
          channelName: 'Test Channel',
          discordChannelId: 'missing-channel',
          roleId: null,
          lastVideoId: 'oldvid000',
        };
        manager._client = { channels: { cache: new Map() } };
        await manager._checkYouTube(entry, 'guild-1');
        assert.strictEqual(entry.lastVideoId, 'oldvid000');
      } finally {
        restoreHttps();
      }
    });

    await test('YouTube alert does not advance lastVideoId when send fails', async () => {
      const restoreHttps = fakeHttps(rssXml);
      try {
        const entry = {
          channelId: ucId,
          channelName: 'Test Channel',
          discordChannelId: 'failing-channel',
          roleId: null,
          lastVideoId: 'oldvid000',
        };
        manager._client = {
          channels: {
            cache: new Map([
              [
                'failing-channel',
                {
                  send: async () => {
                    throw new Error('Missing Permissions');
                  },
                },
              ],
            ]),
          },
        };
        await manager._checkYouTube(entry, 'guild-1');
        assert.strictEqual(entry.lastVideoId, 'oldvid000');
      } finally {
        restoreHttps();
      }
    });

    await test('YouTube alert advances lastVideoId after a successful send', async () => {
      const restoreHttps = fakeHttps(rssXml);
      try {
        const sent = [];
        const entry = {
          channelId: ucId,
          channelName: 'Test Channel',
          discordChannelId: 'ok-channel',
          roleId: null,
          lastVideoId: 'oldvid000',
        };
        manager._client = {
          channels: {
            cache: new Map([['ok-channel', { send: async (payload) => sent.push(payload) }]]),
          },
        };
        await manager._checkYouTube(entry, 'guild-1');
        assert.strictEqual(entry.lastVideoId, 'newvid123');
        assert.strictEqual(sent.length, 1);
      } finally {
        restoreHttps();
      }
    });

    await test('Twitch alert does not set lastLive when the channel is missing or send fails', async () => {
      const restoreHttps = fakeHttps({
        data: [
          {
            id: 'stream-1',
            user_name: 'tester',
            title: 'Live!',
            game_name: 'Game',
            viewer_count: 5,
            started_at: new Date().toISOString(),
          },
        ],
      });
      manager._getTwitchToken = async () => 'token';
      try {
        manager._client = { channels: { cache: new Map() } };
        const entry = { username: 'tester', channelId: 'missing', roleId: null, lastLive: false };
        await manager._checkTwitch(entry, 'guild-1');
        assert.strictEqual(entry.lastLive, false);

        manager._client = {
          channels: {
            cache: new Map([
              [
                'failing',
                {
                  send: async () => {
                    throw new Error('Missing Permissions');
                  },
                },
              ],
            ]),
          },
        };
        const failing = { username: 'tester', channelId: 'failing', roleId: null, lastLive: false };
        await manager._checkTwitch(failing, 'guild-1');
        assert.strictEqual(failing.lastLive, false);

        let sends = 0;
        manager._client = {
          channels: {
            cache: new Map([
              [
                'ok',
                {
                  send: async () => {
                    sends += 1;
                  },
                },
              ],
            ]),
          },
        };
        const ok = { username: 'tester', channelId: 'ok', roleId: null, lastLive: false };
        await manager._checkTwitch(ok, 'guild-2');
        assert.strictEqual(ok.lastLive, true);
        assert.strictEqual(sends, 1);
      } finally {
        restoreHttps();
      }
    });
  } finally {
    manager._client = originalClient;
    manager.save = originalSave;
    manager._getTwitchToken = originalToken;
    manager.data = originalData;
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();

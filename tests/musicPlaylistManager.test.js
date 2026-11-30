/**
 * Playlist manager: concurrent mutations must not lose data.
 *
 * Every mutator used to read the whole file, await, then write it back, so two
 * commands running at the same time could both load the same snapshot and the
 * later write silently dropped the earlier change.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const manager = require('../utils/music/musicPlaylistManager');

let passed = 0;
let failed = 0;
let queue = Promise.resolve();

function test(name, fn) {
  queue = queue.then(async () => {
    try {
      await fn();
      passed += 1;
      console.log(`  ✅ ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`  ❌ ${name}`);
      console.log(`     ${error.message}`);
    }
  });
  return queue;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playlists-'));
manager.dataFile = path.join(dir, 'playlists.json');
fs.writeFileSync(manager.dataFile, '{}');

test('concurrent adds keep every song', async () => {
  const playlist = await manager.createPlaylist('u1', 'Mix');
  const songs = Array.from({ length: 20 }, (_, index) => ({
    title: `Song ${index}`,
    url: `https://example.com/${index}`,
    duration: 1,
  }));

  await Promise.all(songs.map((song) => manager.addSongToPlaylist('u1', playlist.id, song)));

  const stored = await manager.getPlaylist('u1', playlist.id);
  assert.strictEqual(stored.songs.length, 20, `expected 20 songs, got ${stored.songs.length}`);
});

test('concurrent creates produce distinct ids', async () => {
  const created = await Promise.all(
    Array.from({ length: 5 }, (_, index) => manager.createPlaylist('u2', `List ${index}`))
  );

  const ids = new Set(created.map((playlist) => playlist.id));
  assert.strictEqual(ids.size, 5, 'playlist ids must be unique');
  assert.strictEqual((await manager.getUserPlaylists('u2')).length, 5);
});

test('a failed mutation does not wedge the queue', async () => {
  const before = fs.readFileSync(manager.dataFile);
  fs.writeFileSync(manager.dataFile, '{ not json');

  await assert.rejects(manager.createPlaylist('u3', 'Broken'), /JSON/);

  fs.writeFileSync(manager.dataFile, before);
  const playlist = await manager.createPlaylist('u3', 'Recovered');
  assert.ok(playlist.id);
  assert.strictEqual((await manager.getUserPlaylists('u3')).length, 1);
});

test('delete and remove are serialised with adds', async () => {
  const playlist = await manager.createPlaylist('u4', 'Mixed');
  const first = await manager.addSongToPlaylist('u4', playlist.id, {
    title: 'A',
    url: 'https://example.com/a',
    duration: 1,
  });
  await manager.addSongToPlaylist('u4', playlist.id, {
    title: 'B',
    url: 'https://example.com/b',
    duration: 1,
  });

  await Promise.all([
    manager.removeSongFromPlaylist('u4', playlist.id, first.id),
    manager.addSongToPlaylist('u4', playlist.id, {
      title: 'C',
      url: 'https://example.com/c',
      duration: 1,
    }),
  ]);

  const stored = await manager.getPlaylist('u4', playlist.id);
  const titles = stored.songs.map((song) => song.title).sort();
  assert.deepStrictEqual(titles, ['B', 'C']);
});

queue.then(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
  console.log('='.repeat(50));
  if (failed > 0) process.exit(1);
});

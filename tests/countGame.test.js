/**
 * Counting game: the channel is the source of truth. A stored count that lags
 * behind the channel's unbroken run must not end the game (that is what reset a
 * valid "94" after the state file had been frozen at 69), while a real jump,
 * duplicate, or double-post still resets.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), `count-game-test-${process.pid}.json`);
process.env.COUNTING_DATA_FILE = TMP;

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

const KEY = 'guild1_chan1';

function seed(state) {
  fs.writeFileSync(TMP, JSON.stringify({ [KEY]: state }));
}

function readState() {
  return JSON.parse(fs.readFileSync(TMP, 'utf8'))[KEY];
}

function stateAt(currentNumber, extra = {}) {
  return {
    currentNumber,
    lastUserId: 'u-prev',
    lastUsername: 'prev',
    players: ['u-prev'],
    startTime: Date.now() - 60000,
    ...extra,
  };
}

function loadModule() {
  const target = require.resolve('../commands/fun/count');
  delete require.cache[target];
  const log = console.log;
  console.log = () => {};
  try {
    return require('../commands/fun/count');
  } finally {
    console.log = log;
  }
}

function makeMessage({
  content,
  authorId = 'u2',
  username = 'user2',
  history = [],
  channelId = 'chan1',
  guildId = 'guild1',
}) {
  const calls = { replies: [], reactions: [] };
  const fetched = new Map();

  history.forEach((entry, index) => {
    const id = `hist-${index}`;
    fetched.set(id, {
      id,
      content: String(entry.number),
      author: {
        id: entry.authorId || 'u1',
        username: entry.username || 'user1',
        bot: false,
      },
      createdTimestamp: 1_000_000 + index * 1000,
    });
  });

  const message = {
    id: 'msg-current',
    guildId,
    channelId,
    author: { id: authorId, username, bot: false },
    content,
    channel: { messages: { fetch: async () => fetched } },
    reply: async (payload) => {
      calls.replies.push(payload);
      return {};
    },
    react: async (emoji) => {
      calls.reactions.push(emoji);
    },
  };

  return { message, calls };
}

function historyUpTo(lastNumber, count = 12, authorIds = ['u1']) {
  const entries = [];
  for (let n = lastNumber - count + 1; n <= lastNumber; n++) {
    entries.push({
      number: n,
      authorId: authorIds[(n - (lastNumber - count + 1)) % authorIds.length],
    });
  }
  return entries;
}

// ── stale state recovery ────────────────────────────────────────────────────

test('accepts a number the channel already counted while the stored state lagged', async () => {
  seed(stateAt(69, { lastUserId: 'daixyz', lastUsername: 'daixyz' }));
  const count = loadModule();

  const { message, calls } = makeMessage({
    content: '94',
    authorId: 'blackangelsk',
    username: 'blackangelsk',
    history: historyUpTo(93, 24, ['inhalator386', 'daixyz']),
  });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 0, 'the stale state ended the game');
  assert.deepStrictEqual(calls.reactions, ['✅']);

  const state = readState();
  assert.strictEqual(state.currentNumber, 94);
  assert.strictEqual(state.lastUserId, 'blackangelsk');
  assert.ok(state.players.includes('inhalator386'), 'history players were not adopted');
  assert.ok(state.players.includes('blackangelsk'));
});

test('still resets on a real jump', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const { message, calls } = makeMessage({
    content: '96',
    history: [
      { number: 93, authorId: 'u1' },
      { number: 94, authorId: 'u3' },
    ],
  });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 1);
  assert.strictEqual(calls.replies[0].embeds[0].title, '❌ Wrong Number - Game Reset!');
  const fields = Object.fromEntries(
    calls.replies[0].embeds[0].fields.map((f) => [f.name, f.value])
  );
  assert.strictEqual(fields['Expected Number'], '95');
  assert.strictEqual(fields.Got, '96');
  assert.deepStrictEqual(calls.reactions, []);
  assert.strictEqual(readState().currentNumber, 0);
});

test('a duplicate of the last number is not a recovery', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const { message, calls } = makeMessage({
    content: '94',
    authorId: 'u-late',
    history: [
      { number: 93, authorId: 'u1' },
      { number: 94, authorId: 'u3' },
    ],
  });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 1);
  assert.match(calls.replies[0].embeds[0].title, /Wrong Number/);
  assert.strictEqual(readState().currentNumber, 0);
});

test('a channel that sits behind the stored count never recovers', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const { message, calls } = makeMessage({
    content: '51',
    history: [{ number: 50, authorId: 'u1' }],
  });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 1);
  assert.match(calls.replies[0].embeds[0].title, /Wrong Number/);
});

test('same author continuing the channel run is an invalid turn, not a recovery', async () => {
  seed(stateAt(69));
  const count = loadModule();

  const { message, calls } = makeMessage({
    content: '94',
    authorId: 'u2',
    username: 'same-guy',
    history: [
      { number: 92, authorId: 'u1' },
      { number: 93, authorId: 'u2' },
    ],
  });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 1);
  assert.strictEqual(calls.replies[0].embeds[0].title, '❌ Invalid Turn - Game Reset!');
  assert.deepStrictEqual(calls.reactions, []);
  assert.strictEqual(readState().currentNumber, 0);
});

// ── normal flow ─────────────────────────────────────────────────────────────

test('the normal next number is accepted and persisted', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const { message, calls } = makeMessage({ content: '95', authorId: 'u5', username: 'next' });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 0);
  assert.deepStrictEqual(calls.reactions, ['✅']);
  assert.strictEqual(readState().currentNumber, 95);
  assert.strictEqual(readState().lastUserId, 'u5');
});

test('counting twice in a row still resets', async () => {
  seed(stateAt(94, { lastUserId: 'u2' }));
  const count = loadModule();

  const { message, calls } = makeMessage({ content: '95', authorId: 'u2' });

  await count.handleMessage(message);

  assert.strictEqual(calls.replies.length, 1);
  assert.strictEqual(calls.replies[0].embeds[0].title, '❌ Invalid Turn - Game Reset!');
  assert.strictEqual(readState().currentNumber, 0);
});

test('junk and bot messages are ignored', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const junk = makeMessage({ content: 'hello' });
  await count.handleMessage(junk.message);
  assert.strictEqual(junk.calls.replies.length, 0);
  assert.strictEqual(readState().currentNumber, 94);

  const bot = makeMessage({ content: '95' });
  bot.message.author.bot = true;
  await count.handleMessage(bot.message);
  assert.strictEqual(bot.calls.reactions.length, 0);
  assert.strictEqual(readState().currentNumber, 94);
});

test('startGame shares one state instead of creating a second game', async () => {
  seed(stateAt(94));
  const count = loadModule();

  const existing = await count.startGame('guild1', 'chan1');
  assert.strictEqual(existing.created, false);
  assert.strictEqual(existing.gameState.currentNumber, 94);

  const fresh = await count.startGame('guild1', 'chan2');
  assert.strictEqual(fresh.created, true);
  assert.strictEqual(fresh.gameState.currentNumber, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(TMP, 'utf8')).guild1_chan2.currentNumber, 0);
});

test('/count drives the shared state — it has no private counter or collector', async () => {
  seed(stateAt(94));
  loadModule();

  const slash = require('../slashCommands/fun/count');
  const source = fs.readFileSync(path.join(__dirname, '../slashCommands/fun/count.js'), 'utf8');
  assert.ok(
    !/createMessageCollector|new Map\(\)/.test(source),
    'the slash command still keeps its own counting state'
  );

  const replies = [];
  await slash.execute({
    guildId: 'guild1',
    channelId: 'chan1',
    reply: async (payload) => {
      replies.push(payload);
      return {};
    },
  });

  assert.strictEqual(replies.length, 1);
  assert.match(replies[0].content, /Continue with \*\*95\*\*/);
});

// ── report ──────────────────────────────────────────────────────────────────

queue.then(() => {
  try {
    fs.unlinkSync(TMP);
  } catch {
    /* ignore */
  }
  console.log(`\nCounting game: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});

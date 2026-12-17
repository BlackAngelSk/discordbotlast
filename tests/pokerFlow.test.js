/**
 * End-to-end poker flow test.
 *
 * Plays two real hands through commands/fun/poker.multiplayer.v3.js against a
 * fake Discord client: lobby -> join -> start -> fold-out hand -> showdown
 * hand -> next hand -> leave. Nothing is stubbed inside the command; only the
 * Discord objects are fakes. Stats writes are stubbed so data/ is untouched.
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { Resvg } = require('@resvg/resvg-js');

let passed = 0;
let failed = 0;
const pending = [];
let queue = Promise.resolve();

function test(name, fn) {
  queue = queue.then(() =>
    Promise.resolve()
      .then(() => fn())
      .then(
        () => {
          passed++;
          console.log(`  ✅ ${name}`);
        },
        (err) => {
          failed++;
          console.error(`  ❌ ${name}: ${err.message}`);
        }
      )
  );
  pending.push(queue);
}

// ── Fakes ──────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function avatarDataUri(color) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${color}"/><circle cx="32" cy="26" r="12" fill="#fff"/></svg>`;
  return `data:image/png;base64,${new Resvg(svg).render().asPng().toString('base64')}`;
}

const AVATARS = {
  host: avatarDataUri('#2563eb'),
  p2: avatarDataUri('#dc2626'),
  p3: avatarDataUri('#16a34a'),
};

let messageCounter = 0;

class FakeCollector extends EventEmitter {
  constructor(message, options = {}) {
    super();
    this.message = message;
    this.options = options;
    this.stopped = false;
  }

  stop(reason) {
    if (this.stopped) return;
    this.stopped = true;
    this.emit('end', new Map(), reason || 'stopped');
  }

  resetTimer() {}
}

class FakeMessage {
  constructor(channel, payload) {
    this.channel = channel;
    this.guild = channel.guild;
    this.id = `msg${++messageCounter}`;
    this.payload = payload;
    this.collectors = [];
    this.edits = [];
  }

  async edit(payload) {
    this.payload = payload;
    this.edits.push(payload);
    if (this.channel.onEdit) this.channel.onEdit(payload, this);
    return this;
  }

  async reply(payload) {
    const message = new FakeMessage(this.channel, payload);
    this.channel.register(message);
    this.channel.sent.push(message);
    return message;
  }

  createMessageComponentCollector(options) {
    const collector = new FakeCollector(this, options);
    this.collectors.push(collector);
    if (this.channel.onCollector) this.channel.onCollector(collector, this);
    return collector;
  }
}

class FakeChannel {
  constructor(guild) {
    this.id = 'channel1';
    this.guild = guild;
    this.sent = [];
    this.byId = new Map();
    this.onCollector = null;
    this.messages = {
      fetch: async (id) => this.byId.get(id) || null,
    };
  }

  register(message) {
    this.byId.set(message.id, message);
  }

  async send(payload) {
    const message = new FakeMessage(this, payload);
    this.register(message);
    this.sent.push(message);
    return message;
  }
}

function fakeMember(id, name, color) {
  return {
    id,
    displayName: name,
    user: { id, username: name },
    displayAvatarURL: () => AVATARS[color],
    send: async () => {},
  };
}

function fakeUser(id, name) {
  return {
    id,
    username: name,
    displayName: name,
    displayAvatarURL: () => AVATARS.host,
    send: async () => {},
  };
}

function fakeInteraction(member, customId) {
  return {
    customId,
    user: member.user,
    member,
    guildId: 'guild1',
    channelId: 'channel1',
    replied: false,
    deferred: false,
    replies: [],
    async reply(payload) {
      this.replied = true;
      this.replies.push(payload);
    },
    async deferUpdate() {
      this.deferred = true;
    },
    async followUp(payload) {
      this.replies.push(payload);
    },
    async editReply(payload) {
      this.replies.push(payload);
    },
    async showModal() {},
    async awaitModalSubmit() {
      return null;
    },
  };
}

// ── Harness ────────────────────────────────────────────────

async function runFlow() {
  const gameStatsManager = require('../utils/gameStatsManager');
  const originalRecord = gameStatsManager.recordPoker;
  const recorded = [];
  // data/gameStats.json is tracked in git — never write it from a test.
  gameStatsManager.recordPoker = async (userId, result) => {
    recorded.push({ userId, result });
  };

  const { PokerTableManager } = require('../utils/pokerTableManager');
  const cmd = require('../commands/fun/poker.multiplayer.v3');

  const host = fakeMember('host', 'blackangel', 'host');
  const p2 = fakeMember('p2', 'Jakub', 'p2');
  const p3 = fakeMember('p3', 'Marek', 'p3');

  const guild = {
    id: 'guild1',
    members: {
      fetch: async (id) => [host, p2, p3].find((member) => member.id === id) || null,
    },
  };

  const channel = new FakeChannel(guild);
  const state = { handActions: [], turnCollectors: 0, nextHandCollectors: 0, chipTotals: [] };

  // Chips must be conserved (no coins, nothing minted): record every time a
  // hand result hits the table message.
  channel.onEdit = (payload) => {
    const title = payload.embeds && payload.embeds[0] ? payload.embeds[0].data.title || '' : '';
    if (!/Hand complete|Showdown/.test(title)) return;
    const live = Array.from(PokerTableManager.tables.values())[0];
    if (!live) return;
    const total = live.getAllPlayers().reduce((sum, player) => sum + player.chips, live.pot);
    state.chipTotals.push(total);
  };

  const hostMessage = new FakeMessage(channel, { content: '!poker create 6' });
  hostMessage.author = fakeUser('host', 'blackangel');
  hostMessage.member = host;
  channel.register(hostMessage);

  // Drive every collector the command creates.
  channel.onCollector = (collector, message) => {
    setTimeout(async () => {
      try {
        const table = Array.from(PokerTableManager.tables.values())[0];
        if (!table || collector.stopped) return;

        if (!table.gameStarted) {
          const ids = collector.options?.time;
          void ids;
          if (table.getTotalPlayers() < 3 && state.handActions.length === 0) {
            const joiner = table.getTotalPlayers() === 1 ? p2 : p3;
            const interaction = fakeInteraction(joiner, `poker_tbl_join_${table.tableId}`);
            collector.emit('collect', interaction);
            return;
          }
          // next-hand collector (or a stale lobby collector): deal / leave.
          state.nextHandCollectors++;
          if (state.nextHandCollectors === 1) {
            collector.emit('collect', fakeInteraction(host, `poker_tbl_next_${table.tableId}`));
            return;
          }
          // Second time round: everyone leaves, which closes the session.
          for (const player of [host, p2, p3]) {
            collector.emit('collect', fakeInteraction(player, `poker_tbl_leave_${table.tableId}`));
            await sleep(40);
          }
          return;
        }

        // Turn collector: act for whoever is on the clock.
        state.turnCollectors++;

        if (!state.statusChecked) {
          state.statusChecked = true;
          await cmd.execute(hostMessage, ['status']);
        }
        const player = table.getCurrentPlayer();
        if (!player) return;
        const member = [host, p2, p3].find((m) => m.id === player.userId);
        const toCall = table.currentBet - player.bet;

        let action;
        if (table.handNumber === 1 && (player.userId === 'p2' || player.userId === 'p3')) {
          action = 'fold';
        } else if (
          table.handNumber === 2 &&
          table.gamePhase === 'preflop' &&
          player.userId === 'p2'
        ) {
          action = `raise_${table.getMinRaise()}`;
        } else {
          action = toCall > 0 ? 'call' : 'check';
        }

        state.handActions.push(`${table.handNumber}:${player.username}:${action}`);
        collector.emit(
          'collect',
          fakeInteraction(member, `poker_tbl_act_${table.tableId}_${action}`)
        );
      } catch (error) {
        console.error('harness driver error:', error);
      }
    }, 25);
  };

  // 1. Open the table.
  const lobbyMessage = await cmd.execute(hostMessage, ['create', '6']);
  assert.ok(lobbyMessage, 'create returns the lobby message');
  assert.ok(
    lobbyMessage.payload.files && lobbyMessage.payload.files.length === 1,
    'lobby has a table picture'
  );
  assert.strictEqual(lobbyMessage.payload.embeds[0].data.image.url, 'attachment://poker-table.png');

  const table = Array.from(PokerTableManager.tables.values())[0];
  assert.ok(table, 'table is registered');
  assert.strictEqual(table.getTotalPlayers(), 1);

  // 2. Two more players join through the lobby buttons.
  const lobbyCollector = lobbyMessage.collectors[0];
  lobbyCollector.emit('collect', fakeInteraction(p2, `poker_tbl_join_${table.tableId}`));
  await sleep(80);
  lobbyCollector.emit('collect', fakeInteraction(p3, `poker_tbl_join_${table.tableId}`));
  await sleep(120);

  assert.strictEqual(table.getTotalPlayers(), 3, 'three players seated');
  assert.deepStrictEqual(
    table.getAllPlayers().map((p) => p.username),
    ['blackangel', 'Jakub', 'Marek']
  );
  const lobbyEdit = lobbyMessage.payload;
  assert.ok(lobbyEdit.files, 're-rendered lobby still ships a picture');

  // 3. Start the hand — the command awaits each turn, the driver answers.
  await cmd.execute(hostMessage, ['start']);
  await sleep(200);

  // ── Assertions after both hands ─────────────────────────
  assert.ok(state.turnCollectors >= 6, `turns were played (${state.turnCollectors})`);
  assert.ok(
    state.handActions.some((entry) => entry.endsWith(':fold')),
    'a fold happened'
  );
  assert.ok(
    state.handActions.some((entry) => entry.includes(':raise_')),
    'a raise happened'
  );

  const lastEdit = lobbyMessage.edits[lobbyMessage.edits.length - 1];
  assert.ok(lastEdit, 'the table message was edited');
  const showdownEdit = lobbyMessage.edits.find(
    (edit) =>
      edit.embeds &&
      edit.embeds[0].data.fields &&
      edit.embeds[0].data.fields.some((field) => field.name === 'Winning hand')
  );
  assert.ok(showdownEdit, 'the showdown names the winning hand');
  assert.ok(
    showdownEdit.embeds[0].data.title.includes('Showdown'),
    'the result embed is a showdown'
  );
  assert.ok(
    showdownEdit.embeds[0].data.fields.some((field) => field.name === 'Board'),
    'the board is listed'
  );

  assert.strictEqual(recorded.length > 0, true, 'stats were recorded');
  assert.ok(
    recorded.every((entry) => ['win', 'loss', 'tie'].includes(entry.result)),
    'only win/loss/tie stats'
  );

  gameStatsManager.recordPoker = originalRecord;

  // Chips are conserved across hands: 3 x 1,000 with no coins involved.
  assert.ok(state.chipTotals.length >= 2, 'both hands produced a result');
  for (const total of state.chipTotals) {
    assert.strictEqual(total, 3000, `chips conserved per hand (${total})`);
  }

  // Every edit must be a payload Discord will actually accept. A nested
  // components array once made Discord reject the turn edit, so the table
  // showed but no action buttons ever appeared.
  state.actionPayloads = [];
  for (const edit of lobbyMessage.edits) {
    if (edit.components === undefined) continue;
    assert.ok(Array.isArray(edit.components), 'components must be a flat array');
    assert.ok(edit.components.length <= 5, 'at most 5 component rows');

    for (const row of edit.components) {
      assert.ok(!Array.isArray(row), 'no nested component arrays');
      const json = row.toJSON();
      assert.strictEqual(json.type, 1, 'every component is an ACTION_ROW');
      assert.ok(json.components.length > 0 && json.components.length <= 5, '1-5 buttons per row');

      for (const button of json.components) {
        assert.strictEqual(button.type, 2, 'row children are buttons');
        assert.ok(button.custom_id.length <= 100, 'customId fits Discord limit');
      }

      const ids = json.components.map((button) => button.custom_id);
      if (ids.some((id) => id.startsWith('poker_tbl_act_'))) state.actionPayloads.push(edit);
    }
  }

  // !poker status mid-hand must render a table picture, not throw.
  const statusReply = channel.sent.find(
    (message) =>
      message !== lobbyMessage &&
      message.payload &&
      message.payload.embeds &&
      message.payload.files &&
      message.payload.files.length > 0
  );
  assert.ok(state.statusChecked, '!poker status was exercised mid-hand');
  assert.ok(statusReply, '!poker status answered with a table picture');
  assert.strictEqual(statusReply.payload.components, undefined, 'status has no buttons');

  assert.ok(state.actionPayloads.length > 0, 'turn payloads carried action buttons');
  assert.ok(
    state.actionPayloads.some((edit) =>
      edit.components.some((row) =>
        row.toJSON().components.some((button) => button.custom_id.startsWith('poker_tbl_act_'))
      )
    ),
    'at least one edit offered fold/call/raise'
  );

  const firstActionPayload = state.actionPayloads[0];
  const actionIds = firstActionPayload.components.flatMap((row) =>
    row.toJSON().components.map((button) => button.custom_id)
  );
  assert.ok(
    actionIds.some((id) => id.endsWith('_fold')),
    'Fold button present'
  );
  assert.ok(
    actionIds.some((id) => id.endsWith('_call') || id.endsWith('_check')),
    'Call/Check button present'
  );
  assert.ok(
    actionIds.some((id) => id.includes('_raise_')),
    'raise buttons present'
  );
  assert.ok(
    actionIds.some((id) => id.includes('poker_tbl_hand_')),
    'view-cards button present'
  );

  PokerTableManager.cleanupInactiveTables(0);
  return { state };
}

// ── Cases ──────────────────────────────────────────────────

test('two hands play out end-to-end with the table picture', async () => {
  const { state } = await runFlow();
  assert.ok(state.handActions.length > 0);
});

test('the command module exposes a coin-free table lobby helper', () => {
  const cmd = require('../commands/fun/poker.multiplayer.v3');
  assert.strictEqual(typeof cmd.createTableLobby, 'function');
  assert.strictEqual(cmd.name, 'poker');
  assert.ok(cmd.aliases.includes('holdem'));
});

test('slash and prefix surfaces share the same lobby helper', () => {
  const fs = require('fs');
  const slash = fs.readFileSync(
    path.join(__dirname, '..', 'slashCommands', 'fun', 'poker.js'),
    'utf8'
  );
  assert.ok(slash.includes("require('../../commands/fun/poker')"));
  assert.ok(slash.includes('createTableLobby'));
});

Promise.all(pending).then(() => {
  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});

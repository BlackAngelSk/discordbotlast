/**
 * Tests for the coin-free poker stack:
 *   utils/games/pokerTableManager.js  — seats, blinds, action order, side pots
 *   utils/games/pokerHandEvaluator.js — hand ranking / comparison
 *   utils/games/pokerTableRenderer.js — SVG table picture with avatars
 *   commands/fun/poker.multiplayer.v3.js — must not touch the economy
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

const {
  PokerTable,
  PokerTableManagerClass,
  clampInt,
} = require('../utils/games/pokerTableManager');
const { evaluateHand, compareHands } = require('../utils/games/pokerHandEvaluator');
const renderer = require('../utils/games/pokerTableRenderer');

const card = (rank, suit) => ({ rank, suit });

function freshTable(options = {}) {
  return new PokerTable('t1', 'g1', 'c1', { maxSeats: 6, startingStack: 1000, ...options });
}

function seatPlayers(table, count) {
  for (let i = 0; i < count; i++) {
    table.addPlayer(`u${i}`, `Player${i}`, { avatarUrl: `https://cdn.example/${i}.png` });
  }
  return table.getAllPlayers();
}

// ── Manager ────────────────────────────────────────────────

test('clampInt falls back and clamps', () => {
  assert.strictEqual(clampInt(undefined, 2, 8, 6), 6);
  assert.strictEqual(clampInt('12', 2, 8, 6), 8);
  assert.strictEqual(clampInt('1', 2, 8, 6), 2);
  assert.strictEqual(clampInt('nope', 2, 8, 6), 6);
});

test('players take the first free seat and keep it', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  assert.deepStrictEqual(
    table.getAllPlayers().map((p) => p.seatIndex),
    [0, 1, 2]
  );

  table.removePlayer('u1');
  assert.strictEqual(table.seats[1], null);

  table.addPlayer('u9', 'Player9');
  assert.strictEqual(table.getPlayer('u9').seatIndex, 1, 'the freed seat is reused');
  assert.strictEqual(table.getTotalPlayers(), 3);
});

test('a full table refuses more players', () => {
  const table = freshTable({ maxSeats: 2 });
  seatPlayers(table, 2);
  const result = table.addPlayer('extra', 'Extra');
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /full/i);
});

test('host moves to the next player when the host leaves', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  assert.strictEqual(table.hostId, 'u0');
  table.removePlayer('u0');
  assert.strictEqual(table.hostId, 'u1');
});

test('starting a hand posts blinds and deals two cards each', () => {
  const table = freshTable({ bigBlind: 20 });
  seatPlayers(table, 3);
  assert.ok(table.startHand());

  const players = table.getAllPlayers();
  for (const player of players) assert.strictEqual(player.hole.length, 2);

  const sb = players.find((p) => p.isSmallBlind);
  const bb = players.find((p) => p.isBigBlind);
  assert.strictEqual(sb.bet, 10);
  assert.strictEqual(bb.bet, 20);
  assert.strictEqual(table.pot, 30);
  assert.strictEqual(table.currentBet, 20);

  // 3-handed: the player after the big blind acts first preflop.
  const bbIndex = players.findIndex((p) => p.isBigBlind);
  assert.strictEqual(table.getCurrentPlayer().userId, players[(bbIndex + 1) % 3].userId);
});

test('heads-up: the button posts the small blind and acts first', () => {
  const table = freshTable({ bigBlind: 20 });
  seatPlayers(table, 2);
  assert.ok(table.startHand());

  const players = table.getAllPlayers();
  const button = players.find((p) => p.isButton);
  const other = players.find((p) => !p.isButton);

  assert.ok(button.isSmallBlind, 'button is the small blind heads-up');
  assert.ok(other.isBigBlind);
  assert.strictEqual(table.getCurrentPlayer().userId, button.userId);
});

test('minimum raise is the previous raise on top of the current bet', () => {
  const table = freshTable({ bigBlind: 20 });
  seatPlayers(table, 3);
  table.startHand();

  assert.strictEqual(table.getMinRaise(), 40, '20 + 20');

  const actor = table.getCurrentPlayer();
  table.playerBet(actor.userId, 60); // raise to 60 => raise size 40
  assert.strictEqual(table.currentBet, 60);
  assert.strictEqual(table.getMinRaise(), 100);
});

test('a raise reopens the action for everybody else', () => {
  const table = freshTable({ bigBlind: 20 });
  seatPlayers(table, 3);
  table.startHand();

  const [a, b, c] = table.getAllPlayers();
  table.playerCall(a.userId);
  assert.ok(a.hasActedThisRound);

  table.playerBet(b.userId, 100);
  assert.strictEqual(a.hasActedThisRound, false, 'the caller must act again');
  assert.strictEqual(c.hasActedThisRound, false);
  assert.strictEqual(table.getPlayer(b.userId).hasActedThisRound, true);
});

test('calling with a short stack goes all-in', () => {
  const table = freshTable({ bigBlind: 20 });
  seatPlayers(table, 2);
  const short = table.getAllPlayers()[0];
  short.chips = 5;
  table.startHand();

  const allInPlayer = table.getPlayer(short.userId);
  table.playerCall(allInPlayer.userId);
  assert.strictEqual(allInPlayer.chips, 0);
  assert.strictEqual(allInPlayer.allIn, true);
});

test('folding a player leaves the pot untouched and ends the hand for them', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  table.startHand();

  const actor = table.getCurrentPlayer();
  const potBefore = table.pot;
  assert.ok(table.playerFold(actor.userId));
  assert.strictEqual(table.pot, potBefore);
  assert.strictEqual(table.getActivePlayers().length, 2);
  assert.strictEqual(table.playerCheck(actor.userId), false, 'folded players cannot act');
});

test('side pots split by contribution level', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  table.startHand();

  const [a, b, c] = table.getAllPlayers();
  a.chips = 100;
  a.totalBet = 100;
  b.totalBet = 300;
  c.totalBet = 300;
  table.pot = 700;

  const pots = table.calculatePots();
  assert.strictEqual(pots.length, 2);
  assert.strictEqual(pots[0].amount, 300, 'main pot: 100 x 3');
  assert.strictEqual(pots[1].amount, 400, 'side pot: 200 x 2');
  assert.deepStrictEqual(pots[1].eligiblePlayers.sort(), [b.userId, c.userId].sort());
});

test('a lone player still facing a bet must act', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  table.startHand();

  const [a, b, c] = table.getAllPlayers();
  a.chips = 0;
  a.allIn = true;
  a.totalBet = 100;
  b.chips = 0;
  b.allIn = true;
  b.totalBet = 50;
  c.bet = 0;
  table.currentBet = 100;
  table.pot = 250;

  assert.strictEqual(table.getActionablePlayers().length, 1);
  assert.strictEqual(
    table.isBettingRoundComplete(),
    false,
    'the only player left owes 100 and gets to call or fold'
  );

  table.playerCall(c.userId);
  assert.strictEqual(table.isBettingRoundComplete(), true, 'round closes once they call');
});

test('nobody owing chips closes the round with one player left', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  table.startHand();

  const [a, b, c] = table.getAllPlayers();
  a.allIn = true;
  b.allIn = true;
  table.currentBet = 0;
  c.bet = 0;

  assert.strictEqual(table.getActionablePlayers().length, 1);
  assert.strictEqual(table.isBettingRoundComplete(), true, 'no bet to answer, nothing to do');
});

test('busted players are dropped when the next hand starts', () => {
  const table = freshTable();
  seatPlayers(table, 3);
  table.startHand();
  table.getPlayer('u1').chips = 0;
  table.resetForNextHand();
  assert.ok(table.startHand());
  assert.strictEqual(table.getPlayer('u1'), null);
  assert.strictEqual(table.getTotalPlayers(), 2);
});

test('manager tracks a user to exactly one table', () => {
  const manager = new PokerTableManagerClass();
  const first = manager.createTable('g', 'c', { maxSeats: 4 });
  const second = manager.createTable('g', 'c2', { maxSeats: 4 });

  assert.ok(manager.addPlayerToTable(first.tableId, 'u1', 'One').ok);
  const again = manager.addPlayerToTable(second.tableId, 'u1', 'One');
  assert.strictEqual(again.ok, true, 'table-level add succeeds...');
  assert.strictEqual(
    manager.getUserTable('u1').tableId,
    second.tableId,
    '...and the pointer moves'
  );

  manager.removePlayerFromTable('u1');
  assert.strictEqual(manager.getUserTable('u1'), null);
  assert.strictEqual(manager.closeTable(first.tableId), true);
});

test('inactive tables are cleaned up', () => {
  const manager = new PokerTableManagerClass();
  const table = manager.createTable('g', 'c', {});
  manager.addPlayerToTable(table.tableId, 'u1', 'One');
  table.lastActivityTime = Date.now() - 20 * 60 * 1000;

  assert.strictEqual(manager.cleanupInactiveTables(), 1);
  assert.strictEqual(manager.getTable(table.tableId), null);
  assert.strictEqual(manager.getUserTable('u1'), null);
});

// ── Hand evaluation ────────────────────────────────────────

test('royal flush beats a straight flush beats quads', () => {
  const royal = evaluateHand([
    card('A', '♠'),
    card('K', '♠'),
    card('Q', '♠'),
    card('J', '♠'),
    card('10', '♠'),
  ]);
  const straightFlush = evaluateHand([
    card('9', '♥'),
    card('8', '♥'),
    card('7', '♥'),
    card('6', '♥'),
    card('5', '♥'),
  ]);
  const quads = evaluateHand([
    card('4', '♠'),
    card('4', '♥'),
    card('4', '♦'),
    card('4', '♣'),
    card('A', '♠'),
  ]);

  assert.strictEqual(royal.name, 'Royal Flush');
  assert.strictEqual(straightFlush.name, 'Straight Flush');
  assert.strictEqual(quads.name, 'Four of a Kind');
  assert.ok(compareHands(royal, straightFlush) > 0);
  assert.ok(compareHands(straightFlush, quads) > 0);
});

test('the wheel A-2-3-4-5 counts as a straight', () => {
  const wheel = evaluateHand([
    card('A', '♠'),
    card('2', '♥'),
    card('3', '♦'),
    card('4', '♣'),
    card('5', '♠'),
  ]);
  assert.strictEqual(wheel.name, 'Straight');

  const sixHigh = evaluateHand([
    card('6', '♠'),
    card('2', '♥'),
    card('3', '♦'),
    card('4', '♣'),
    card('5', '♠'),
  ]);
  assert.ok(compareHands(sixHigh, wheel) > 0, '6-high straight beats the wheel');
});

test('best five of seven are picked', () => {
  const hand = evaluateHand([
    card('A', '♠'),
    card('A', '♥'),
    card('K', '♦'),
    card('K', '♣'),
    card('2', '♠'),
    card('7', '♥'),
    card('9', '♦'),
  ]);
  assert.strictEqual(hand.name, 'Two Pair');
  assert.deepStrictEqual(hand.tiebreak.slice(0, 2), [14, 13]);
  assert.strictEqual(hand.cards.length, 5);
});

test('identical hands split', () => {
  const board = [card('A', '♠'), card('K', '♥'), card('Q', '♦'), card('J', '♣'), card('10', '♠')];
  const hero = evaluateHand([card('2', '♥'), card('3', '♦'), ...board]);
  const villain = evaluateHand([card('4', '♥'), card('5', '♦'), ...board]);
  assert.strictEqual(compareHands(hero, villain), 0);
});

test('kicker decides between equal pairs', () => {
  const board = [card('A', '♠'), card('A', '♥'), card('7', '♦'), card('4', '♣'), card('2', '♠')];
  const kingKicker = evaluateHand([card('K', '♥'), card('3', '♦'), ...board]);
  const queenKicker = evaluateHand([card('Q', '♥'), card('3', '♣'), ...board]);
  assert.ok(compareHands(kingKicker, queenKicker) > 0);
});

// ── Renderer ───────────────────────────────────────────────

test('table SVG draws the felt art, every seat and the board', () => {
  const svg = renderer.buildPokerTableSvg({
    maxSeats: 6,
    phaseLabel: 'flop',
    handNumber: 2,
    showCards: true,
    showBets: true,
    pot: 340,
    community: [card('A', '♠'), card('10', '♥'), card('K', '♦')],
    note: 'Player0 to act',
    players: [
      {
        seatIndex: 0,
        username: 'blackangel',
        avatarData: 'data:image/png;base64,AAA',
        chips: 780,
        bet: 120,
        hole: [card('A', '♥'), card('K', '♠')],
        reveal: true,
        isTurn: true,
        isButton: true,
      },
      { seatIndex: 3, username: 'Jakub', avatarUrl: null, chips: 1000, folded: true },
    ],
  });

  assert.ok(svg.startsWith('<?xml'), 'valid SVG document');
  assert.ok(svg.includes("TEXAS HOLD'EM"), 'felt artwork is inlined');
  assert.ok(svg.includes('data:image/png;base64,AAA'), 'avatar data URI is embedded');
  assert.ok(svg.includes('blackangel') && svg.includes('Jakub'), 'name plates render');
  assert.ok(svg.includes('POT 340'), 'pot is on the table');
  assert.ok(svg.includes('HAND #2'), 'hand badge is on the table');
  assert.ok(svg.includes('Player0 to act'), 'note is rendered');

  // 6 seats with 2 players => 4 empty seat markers.
  assert.strictEqual((svg.match(/stroke-dasharray="8 7"/g) || []).length, 4);
});

test('lobby SVG hides the board and shows the empty seats', () => {
  const svg = renderer.buildPokerTableSvg({
    maxSeats: 4,
    phaseLabel: 'lobby',
    showCards: false,
    showBets: false,
    showPot: false,
    note: 'Waiting for players',
    players: [{ seatIndex: 1, username: 'Solo', avatarData: null, chips: 1000 }],
  });

  assert.ok(!svg.includes('POT '), 'no pot pill in the lobby');
  assert.ok(!svg.includes('stroke-dasharray="7 6"'), 'no community card slots in the lobby');
  assert.strictEqual((svg.match(/stroke-dasharray="8 7"/g) || []).length, 3);
});

test('renderer produces a real PNG', async () => {
  const png = await renderer.renderPokerTablePng({
    maxSeats: 6,
    phaseLabel: 'preflop',
    showCards: true,
    showBets: true,
    pot: 30,
    community: [],
    note: 'heads up',
    players: [
      { seatIndex: 0, username: 'A', chips: 990, bet: 10, hole: [card('A', '♠'), card('2', '♥')] },
      { seatIndex: 1, username: 'B', chips: 980, bet: 20, hole: [card('K', '♦'), card('3', '♣')] },
    ],
  });

  assert.ok(Buffer.isBuffer(png), 'returns a buffer');
  assert.ok(png.length > 5000, 'buffer looks like a rendered image');
  assert.strictEqual(png.slice(1, 4).toString('ascii'), 'PNG', 'PNG magic bytes');
});

test('avatar fetch failures degrade to an initials badge', async () => {
  renderer.clearAvatarCache();
  const uri = await renderer.fetchAvatarDataUri('https://invalid.invalid/avatar.png');
  assert.strictEqual(uri, null);

  const svg = renderer.buildPokerTableSvg({
    maxSeats: 2,
    players: [{ seatIndex: 0, username: 'Nobody', avatarData: null, chips: 1000 }],
  });
  assert.ok(svg.includes('NO'), 'initials stand in for a missing avatar');
});

// ── Coin-free guarantee ────────────────────────────────────

test('the poker command never touches the economy', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'commands', 'fun', 'poker.multiplayer.v3.js'),
    'utf8'
  );
  assert.ok(!/economyManager/.test(source), 'no economy manager import');
  assert.ok(!/removeMoney|addMoney|getUserData/.test(source), 'no coin transfers');
  assert.ok(!/originalBuyIn|maxPot|isFlexible/.test(source), 'no coin buy-in concept left');
});

test('the poker command is loaded from the v3 implementation', () => {
  const proxy = fs.readFileSync(path.join(__dirname, '..', 'commands', 'fun', 'poker.js'), 'utf8');
  assert.ok(proxy.includes('poker.multiplayer.v3'));
});

// ── Summary ────────────────────────────────────────────────

Promise.all(pending).then(() => {
  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});

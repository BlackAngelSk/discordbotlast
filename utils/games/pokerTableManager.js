'use strict';

/**
 * Coin-free multiplayer poker tables.
 *
 * Every player is dealt a fixed chip stack when they sit down — no economy
 * balance, no buy-in, no refunds. Chips are only valid for the life of the
 * table, which keeps the game playable for anyone and removes every coin
 * transfer from the command flow.
 */

const { createShuffledDeck } = require('./playingCards');

const DEFAULTS = {
  maxSeats: 6,
  startingStack: 1000,
  bigBlind: 20,
};

class PokerPlayer {
  constructor({ userId, username, seatIndex, chips, avatarUrl = null }) {
    this.userId = userId;
    this.username = username;
    this.avatarUrl = avatarUrl;
    this.seatIndex = seatIndex;
    this.chips = chips;
    this.startingChips = chips;
    this.hole = [];
    this.bet = 0;
    this.totalBet = 0;
    this.folded = false;
    this.allIn = false;
    this.isButton = false;
    this.isSmallBlind = false;
    this.isBigBlind = false;
    this.hasActedThisRound = false;
    this.eliminated = false;
  }

  reset() {
    this.hole = [];
    this.bet = 0;
    this.totalBet = 0;
    this.folded = false;
    this.allIn = false;
    this.hasActedThisRound = false;
  }
}

class PokerTable {
  constructor(tableId, guildId, channelId, options = {}) {
    this.tableId = tableId;
    this.guildId = guildId;
    this.channelId = channelId;

    this.maxSeats = clampInt(options.maxSeats, 2, 8, DEFAULTS.maxSeats);
    this.startingStack = clampInt(options.startingStack, 100, 1_000_000, DEFAULTS.startingStack);
    this.bigBlind = clampInt(
      options.bigBlind,
      2,
      Math.floor(this.startingStack / 2),
      DEFAULTS.bigBlind
    );
    this.smallBlind = Math.max(1, Math.floor(this.bigBlind / 2));

    this.players = new Map(); // userId -> PokerPlayer
    this.seats = new Array(this.maxSeats).fill(null); // seatIndex -> userId
    this.hostId = null;
    this.messageId = null;

    this.deck = [];
    this.community = [];
    this.pot = 0;
    this.currentBet = 0;
    this.currentPlayerIndex = 0;
    this.gameStarted = false;
    this.gamePhase = 'waiting'; // waiting | preflop | flop | turn | river | showdown
    this.handNumber = 0;
    this.buttonSeat = -1;
    this.lastActivityTime = Date.now();
    this.lastRaiseAmount = this.bigBlind;
    this.lastAggressorId = null;
  }

  // ── Seating ────────────────────────────────────────────────

  get freeSeat() {
    return this.seats.findIndex((userId) => userId === null);
  }

  addPlayer(userId, username, options = {}) {
    if (this.players.has(userId))
      return { ok: false, error: 'You are already seated at this table.' };
    if (this.gameStarted) return { ok: false, error: 'This hand is already running.' };

    const seatIndex = this.freeSeat;
    if (seatIndex === -1) return { ok: false, error: 'This table is full.' };

    const player = new PokerPlayer({
      userId,
      username,
      seatIndex,
      chips: options.chips || this.startingStack,
      avatarUrl: options.avatarUrl || null,
    });

    this.players.set(userId, player);
    this.seats[seatIndex] = userId;
    if (!this.hostId) this.hostId = userId;
    this.touch();
    return { ok: true, player };
  }

  removePlayer(userId) {
    const player = this.players.get(userId);
    if (!player) return false;

    if (this.seats[player.seatIndex] === userId) this.seats[player.seatIndex] = null;
    this.players.delete(userId);

    if (this.hostId === userId) {
      const next = this.getAllPlayers()[0];
      this.hostId = next ? next.userId : null;
    }

    this.touch();
    return true;
  }

  getPlayer(userId) {
    return this.players.get(userId) || null;
  }

  /** Players ordered by seat, which is also the table's action order. */
  getAllPlayers() {
    return Array.from(this.players.values()).sort((a, b) => a.seatIndex - b.seatIndex);
  }

  getActivePlayers() {
    return this.getAllPlayers().filter((p) => !p.folded);
  }

  getActionablePlayers() {
    return this.getActivePlayers().filter((p) => !p.allIn);
  }

  getTotalPlayers() {
    return this.players.size;
  }

  canStartGame() {
    return this.players.size >= 2;
  }

  touch() {
    this.lastActivityTime = Date.now();
  }

  // ── Hand lifecycle ─────────────────────────────────────────

  startHand() {
    if (!this.canStartGame()) return false;

    // Drop anyone who lost their stack in an earlier hand.
    for (const player of this.getAllPlayers()) {
      if (player.chips <= 0) this.removePlayer(player.userId);
    }
    if (!this.canStartGame()) return false;

    this.gameStarted = true;
    this.gamePhase = 'preflop';
    this.handNumber += 1;
    this.setupHand();
    this.touch();
    return true;
  }

  setupHand() {
    this.deck = createShuffledDeck();
    this.community = [];
    this.pot = 0;
    this.currentBet = 0;
    this.lastRaiseAmount = this.bigBlind;
    this.lastAggressorId = null;

    const players = this.getAllPlayers();
    const count = players.length;

    players.forEach((p) => {
      p.reset();
      p.isButton = false;
      p.isSmallBlind = false;
      p.isBigBlind = false;
    });

    // Move the button to the next occupied seat (wrapping around).
    const occupied = this.seats.map((userId, index) => (userId ? index : -1)).filter((i) => i >= 0);
    const nextSeat =
      this.buttonSeat === -1 ? occupied[0] : occupied.find((i) => i > this.buttonSeat);
    this.buttonSeat = nextSeat === undefined ? occupied[0] : nextSeat;

    const buttonIndex = players.findIndex((p) => p.seatIndex === this.buttonSeat);
    const sbIndex = count === 2 ? buttonIndex : (buttonIndex + 1) % count;
    const bbIndex = count === 2 ? (buttonIndex + 1) % count : (buttonIndex + 2) % count;

    players[buttonIndex].isButton = true;
    players[sbIndex].isSmallBlind = true;
    players[bbIndex].isBigBlind = true;

    // Deal two cards each, one at a time like a real dealer.
    for (let round = 0; round < 2; round++) {
      for (const player of players) player.hole.push(this.deck.pop());
    }

    const sbPlayer = players[sbIndex];
    const bbPlayer = players[bbIndex];
    this.postBlind(sbPlayer, Math.min(this.smallBlind, sbPlayer.chips));
    this.postBlind(bbPlayer, Math.min(this.bigBlind, bbPlayer.chips));

    this.currentBet = Math.max(sbPlayer.bet, bbPlayer.bet);
    this.lastRaiseAmount = this.bigBlind;

    // Preflop action starts left of the big blind (heads-up: the button acts first).
    this.currentPlayerIndex = count === 2 ? buttonIndex : (bbIndex + 1) % count;
    this.skipInactive();
  }

  postBlind(player, amount) {
    const posted = Math.min(amount, player.chips);
    player.chips -= posted;
    player.bet += posted;
    player.totalBet += posted;
    this.pot += posted;
    if (player.chips === 0) player.allIn = true;
  }

  getCurrentPlayer() {
    const players = this.getAllPlayers();
    if (players.length === 0) return null;
    return players[this.currentPlayerIndex % players.length] || null;
  }

  /** Advance to the next player who can still act; false when nobody can. */
  skipInactive() {
    const players = this.getAllPlayers();
    if (players.length === 0) return false;

    for (let attempts = 0; attempts < players.length; attempts++) {
      const current = this.getCurrentPlayer();
      if (current && !current.folded && !current.allIn) return true;
      this.currentPlayerIndex = (this.currentPlayerIndex + 1) % players.length;
    }
    return false;
  }

  nextPlayer() {
    const players = this.getAllPlayers();
    if (players.length === 0) return;
    this.currentPlayerIndex = (this.currentPlayerIndex + 1) % players.length;
    this.skipInactive();
    this.touch();
  }

  getMinRaise() {
    return Math.max(this.currentBet + this.lastRaiseAmount, this.bigBlind);
  }

  // ── Actions ────────────────────────────────────────────────

  playerBet(userId, amount) {
    const player = this.getPlayer(userId);
    if (!player || player.folded || player.allIn) return false;

    const contribution = Math.min(Math.max(0, Math.floor(amount)), player.chips);
    if (contribution <= 0) return false;

    player.chips -= contribution;
    player.bet += contribution;
    player.totalBet += contribution;
    this.pot += contribution;

    if (player.bet > this.currentBet) {
      const raiseSize = player.bet - this.currentBet;
      this.lastRaiseAmount = Math.max(raiseSize, this.bigBlind);
      this.lastAggressorId = userId;
      this.currentBet = player.bet;
      // A raise reopens the action for everybody else.
      for (const other of this.getAllPlayers()) {
        if (other.userId !== userId && !other.folded) other.hasActedThisRound = false;
      }
    }

    if (player.chips === 0) player.allIn = true;
    player.hasActedThisRound = true;
    this.touch();
    return true;
  }

  playerCall(userId) {
    const player = this.getPlayer(userId);
    if (!player || player.folded || player.allIn) return false;

    const toCall = this.currentBet - player.bet;
    if (toCall <= 0) return false;
    return this.playerBet(userId, toCall);
  }

  playerCheck(userId) {
    const player = this.getPlayer(userId);
    if (!player || player.folded || player.allIn) return false;
    if (player.bet !== this.currentBet) return false;
    player.hasActedThisRound = true;
    this.touch();
    return true;
  }

  playerFold(userId) {
    const player = this.getPlayer(userId);
    if (!player || player.folded) return false;
    player.folded = true;
    player.hasActedThisRound = true;
    this.touch();
    return true;
  }

  // ── Streets ────────────────────────────────────────────────

  dealFlop() {
    if (this.deck.length < 4) return false;
    this.deck.pop(); // burn
    this.community.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
    this.gamePhase = 'flop';
    this.openStreet();
    return true;
  }

  dealTurn() {
    if (this.deck.length < 2) return false;
    this.deck.pop();
    this.community.push(this.deck.pop());
    this.gamePhase = 'turn';
    this.openStreet();
    return true;
  }

  dealRiver() {
    if (this.deck.length < 2) return false;
    this.deck.pop();
    this.community.push(this.deck.pop());
    this.gamePhase = 'river';
    this.openStreet();
    return true;
  }

  openStreet() {
    for (const player of this.getAllPlayers()) {
      if (!player.folded) {
        player.bet = 0;
        player.hasActedThisRound = false;
      }
    }
    this.currentBet = 0;
    this.lastRaiseAmount = this.bigBlind;
    this.lastAggressorId = null;

    // First active seat left of the button acts first after the flop.
    const players = this.getAllPlayers();
    const buttonIndex = players.findIndex((p) => p.isButton);
    this.currentPlayerIndex = (buttonIndex + 1) % players.length;
    this.skipInactive();
    this.touch();
  }

  /** True when every player who can act has matched the bet and acted. */
  isBettingRoundComplete() {
    const actionable = this.getActionablePlayers();
    if (actionable.length === 0) return true;
    // With one player left they still get to call a shove or fold — they just
    // cannot open a bet with nobody left to answer it.
    if (actionable.length === 1) return actionable[0].bet >= this.currentBet;
    return actionable.every((p) => p.hasActedThisRound && (p.bet === this.currentBet || p.allIn));
  }

  // ── Pots & payouts ─────────────────────────────────────────

  calculatePots() {
    const contributions = this.getAllPlayers()
      .filter((p) => p.totalBet > 0)
      .map((p) => ({ userId: p.userId, amount: p.totalBet, folded: p.folded }))
      .sort((a, b) => a.amount - b.amount);

    const pots = [];
    let processed = 0;

    for (let i = 0; i < contributions.length; i++) {
      const level = contributions[i].amount;
      if (level === processed) continue;

      const slice = level - processed;
      const contributors = contributions.length - i;
      const amount = slice * contributors;

      const eligiblePlayers = this.getAllPlayers()
        .filter((p) => p.totalBet >= level && !p.folded)
        .map((p) => p.userId);

      if (amount > 0 && eligiblePlayers.length > 0) {
        pots.push({ amount, eligiblePlayers });
      }
      processed = level;
    }

    const total = pots.reduce((sum, pot) => sum + pot.amount, 0);
    const remainder = this.pot - total;
    if (remainder > 0 && pots.length > 0) pots[0].amount += remainder;
    else if (remainder > 0) pots.push({ amount: remainder, eligiblePlayers: [] });

    return pots;
  }

  /** Folded players' chips stay in the pot; this pays out every side pot. */
  distribute(payouts) {
    for (const [userId, amount] of payouts) {
      const player = this.getPlayer(userId);
      if (player) player.chips += amount;
    }
  }

  // ── Reset ──────────────────────────────────────────────────

  /** Clear the table for the next hand, keeping stacks and seats. */
  resetForNextHand() {
    this.community = [];
    this.pot = 0;
    this.currentBet = 0;
    this.lastRaiseAmount = this.bigBlind;
    this.lastAggressorId = null;
    this.gameStarted = false;
    this.gamePhase = 'waiting';

    for (const player of this.getAllPlayers()) player.reset();
    this.touch();
  }

  end() {
    this.resetForNextHand();
    this.deck = [];
    this.gamePhase = 'waiting';
  }
}

class PokerTableManager {
  constructor() {
    this.tables = new Map();
    this.userTables = new Map();
    this.createCooldowns = new Map();
    this.COOLDOWN_MS = 15_000;
  }

  createTable(guildId, channelId, options = {}) {
    const tableId = `poker_${guildId}_${channelId}_${Date.now().toString(36)}`;
    const table = new PokerTable(tableId, guildId, channelId, options);
    this.tables.set(tableId, table);
    return table;
  }

  getTable(tableId) {
    return this.tables.get(tableId) || null;
  }

  getTableByMessage(messageId) {
    for (const table of this.tables.values()) {
      if (table.messageId === messageId) return table;
    }
    return null;
  }

  /** Waiting (not started) table in a channel, newest first. */
  getWaitingTable(guildId, channelId) {
    const candidates = Array.from(this.tables.values()).filter(
      (t) =>
        t.guildId === guildId && t.channelId === channelId && !t.gameStarted && t.freeSeat !== -1
    );
    return candidates.length ? candidates[candidates.length - 1] : null;
  }

  getRunningTable(guildId, channelId) {
    for (const table of this.tables.values()) {
      if (table.guildId === guildId && table.channelId === channelId && table.gameStarted)
        return table;
    }
    return null;
  }

  getUserTable(userId) {
    const tableId = this.userTables.get(userId);
    return tableId ? this.tables.get(tableId) || null : null;
  }

  addPlayerToTable(tableId, userId, username, options = {}) {
    const table = this.tables.get(tableId);
    if (!table) return { ok: false, error: 'That table is gone.' };

    const result = table.addPlayer(userId, username, options);
    if (result.ok) this.userTables.set(userId, tableId);
    return result;
  }

  removePlayerFromTable(userId) {
    const table = this.getUserTable(userId);
    if (!table) return false;

    table.removePlayer(userId);
    this.userTables.delete(userId);

    if (table.getTotalPlayers() === 0) this.tables.delete(table.tableId);
    return true;
  }

  closeTable(tableId) {
    const table = this.tables.get(tableId);
    if (!table) return false;

    for (const player of table.getAllPlayers()) this.userTables.delete(player.userId);
    this.tables.delete(tableId);
    return true;
  }

  getCreateCooldown(userId) {
    const last = this.createCooldowns.get(userId);
    if (!last) return 0;
    const remaining = this.COOLDOWN_MS - (Date.now() - last);
    return remaining > 0 ? remaining : 0;
  }

  setCreateCooldown(userId) {
    this.createCooldowns.set(userId, Date.now());
  }

  cleanupInactiveTables(inactivityTimeout = 15 * 60 * 1000) {
    const now = Date.now();
    const removed = [];

    for (const [tableId, table] of this.tables) {
      if (now - table.lastActivityTime > inactivityTimeout) {
        for (const player of table.getAllPlayers()) this.userTables.delete(player.userId);
        removed.push(tableId);
      }
    }
    removed.forEach((tableId) => this.tables.delete(tableId));
    return removed.length;
  }
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const pokerTableManager = new PokerTableManager();

module.exports = {
  PokerTableManager: pokerTableManager,
  PokerTableManagerClass: PokerTableManager,
  PokerTable,
  PokerPlayer,
  clampInt,
};

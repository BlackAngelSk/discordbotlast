'use strict';

/**
 * Texas Hold'em hand evaluation.
 *
 * evaluateHand() scores the best five-card hand out of the given cards and
 * returns { name, emoji, value, tiebreak, cards }. compareHands() orders two
 * evaluated hands (positive = a wins). Both are pure and side-effect free so
 * they can be unit tested without a Discord client.
 */

const RANK_VALUE = {
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  7: 7,
  8: 8,
  9: 9,
  10: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

const HANDS = {
  ROYAL_FLUSH: { name: 'Royal Flush', emoji: '👑', value: 10 },
  STRAIGHT_FLUSH: { name: 'Straight Flush', emoji: '🌈', value: 9 },
  FOUR_OF_A_KIND: { name: 'Four of a Kind', emoji: '4️⃣', value: 8 },
  FULL_HOUSE: { name: 'Full House', emoji: '🏠', value: 7 },
  FLUSH: { name: 'Flush', emoji: '🌊', value: 6 },
  STRAIGHT: { name: 'Straight', emoji: '📏', value: 5 },
  THREE_OF_A_KIND: { name: 'Three of a Kind', emoji: '3️⃣', value: 4 },
  TWO_PAIR: { name: 'Two Pair', emoji: '👥', value: 3 },
  ONE_PAIR: { name: 'One Pair', emoji: '👤', value: 2 },
  HIGH_CARD: { name: 'High Card', emoji: '🃏', value: 1 },
};

function cardValue(rank) {
  return RANK_VALUE[rank] || 0;
}

function combinations(items, size) {
  if (size === 0) return [[]];
  if (items.length < size) return [];

  const [head, ...tail] = items;
  const withHead = combinations(tail, size - 1).map((combo) => [head, ...combo]);
  const withoutHead = combinations(tail, size);
  return [...withHead, ...withoutHead];
}

function isStraight(sortedDesc) {
  if (new Set(sortedDesc).size !== 5) return false;
  if (sortedDesc[0] - sortedDesc[4] === 4) return true;
  // Wheel: A-2-3-4-5, where the ace plays low.
  return (
    sortedDesc[0] === 14 &&
    sortedDesc[1] === 5 &&
    sortedDesc[2] === 4 &&
    sortedDesc[3] === 3 &&
    sortedDesc[4] === 2
  );
}

function scoreFive(cards) {
  const ranks = cards.map((c) => cardValue(c.rank)).sort((a, b) => b - a);
  const suits = cards.map((c) => c.suit);
  const flush = new Set(suits).size === 1;
  const straight = isStraight(ranks);
  const straightHigh =
    ranks[0] === 14 && ranks[1] === 5 && ranks[2] === 4 && ranks[3] === 3 && ranks[4] === 2
      ? 5
      : ranks[0];

  const counts = new Map();
  for (const rank of ranks) counts.set(rank, (counts.get(rank) || 0) + 1);

  const groups = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const four = groups.find((g) => g[1] === 4);
  const three = groups.find((g) => g[1] === 3);
  const pairs = groups.filter((g) => g[1] === 2).map((g) => g[0]);
  const singles = groups
    .filter((g) => g[1] === 1)
    .map((g) => g[0])
    .sort((a, b) => b - a);

  if (flush && straight && straightHigh === 14) {
    return { ...HANDS.ROYAL_FLUSH, tiebreak: [14] };
  }
  if (flush && straight) {
    return { ...HANDS.STRAIGHT_FLUSH, tiebreak: [straightHigh] };
  }
  if (four) {
    return { ...HANDS.FOUR_OF_A_KIND, tiebreak: [four[0], singles[0] || 0] };
  }
  if (three && pairs.length > 0) {
    return { ...HANDS.FULL_HOUSE, tiebreak: [three[0], Math.max(...pairs)] };
  }
  if (flush) {
    return { ...HANDS.FLUSH, tiebreak: ranks };
  }
  if (straight) {
    return { ...HANDS.STRAIGHT, tiebreak: [straightHigh] };
  }
  if (three) {
    return { ...HANDS.THREE_OF_A_KIND, tiebreak: [three[0], ...singles] };
  }
  if (pairs.length >= 2) {
    const sorted = [...pairs].sort((a, b) => b - a);
    return { ...HANDS.TWO_PAIR, tiebreak: [sorted[0], sorted[1], singles[0] || 0] };
  }
  if (pairs.length === 1) {
    return { ...HANDS.ONE_PAIR, tiebreak: [pairs[0], ...singles] };
  }
  return { ...HANDS.HIGH_CARD, tiebreak: ranks };
}

/** Best five-card hand from any number of cards (2 hole + 5 board, typically). */
function evaluateHand(cards) {
  const pool = (cards || []).filter((c) => c && c.rank && c.suit);
  if (pool.length < 5) {
    return { ...HANDS.HIGH_CARD, cards: pool, tiebreak: [] };
  }

  let best = null;
  for (const combo of combinations(pool, 5)) {
    const scored = scoreFive(combo);
    if (!best || scored.value > best.value) {
      best = { ...scored, cards: combo };
    }
  }
  return best;
}

/** Positive when `a` beats `b`, negative when `b` wins, 0 on a split. */
function compareHands(a, b) {
  if (!a || !b) return 0;
  if (a.value !== b.value) return a.value - b.value;

  const at = a.tiebreak || [];
  const bt = b.tiebreak || [];
  const length = Math.max(at.length, bt.length);
  for (let i = 0; i < length; i++) {
    const av = at[i] === undefined ? 0 : at[i];
    const bv = bt[i] === undefined ? 0 : bt[i];
    if (av !== bv) return av - bv;
  }
  return 0;
}

/** Human readable label, e.g. "🏠 Full House". */
function describeHand(hand) {
  if (!hand) return 'Unknown';
  return `${hand.emoji} ${hand.name}`;
}

module.exports = {
  HANDS,
  RANK_VALUE,
  cardValue,
  evaluateHand,
  compareHands,
  describeHand,
};

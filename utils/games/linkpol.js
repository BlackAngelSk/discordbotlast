'use strict';

/**
 * "LinkedIn or Interpol?" — a deduction minigame: the bot shows a face plus a
 * name, nationality and age; the player guesses whether the person is a
 * LinkedIn-style professional or the subject of an Interpol Red Notice.
 *
 * Data sources (both public, no API keys):
 *  - Interpol public notices API (`ws-public.interpol.int/notices/v1/red`).
 *    It sits behind Akamai: plain curl/undici requests are answered with a 403
 *    "Access Denied" page unless the full browser header set below is sent.
 *  - randomuser.me for the LinkedIn side (random name, nationality, age and
 *    portrait — never a real Red Notice).
 *
 * Photos are downloaded by the bot and attached to the message instead of being
 * hot-linked: Discord's image proxy would hit the same Akamai wall for the
 * Interpol images, and randomuser portraits are only 128 px (attaching them
 * keeps both sides in one code path).
 */

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
} = require('discord.js');

const INTERPOL_LIST_URL = 'https://ws-public.interpol.int/notices/v1/red';
const INTERPOL_PAGE_SIZE = 10; // the API caps resultPerPage at 10
const INTERPOL_PAGES_PER_REFRESH = 3;
const INTERPOL_MAX_PAGE = 600; // total ≈ 6.4k notices → ~640 pages; stay inside
const RANDOMUSER_URL =
  'https://randomuser.me/api/?results=50&inc=name,nat,gender,dob,picture&noinfo';

const REQUEST_TIMEOUT_MS = 15000;
const POOL_TTL_MS = 10 * 60 * 1000;
const PHOTO_TTL_MS = 30 * 60 * 1000;

const DEFAULT_ROUNDS = 5;
const MIN_ROUNDS = 3;
const MAX_ROUNDS = 15;

const NEUTRAL_COLOR = 0x5865f2;
const GOOD_COLOR = 0x57f287;
const BAD_COLOR = 0xed4245;

// Full Chrome-ish header set: Akamai on ws-public.interpol.int 403s otherwise.
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.interpol.int/',
  Origin: 'https://www.interpol.int',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Linux"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-site',
};

const IMAGE_HEADERS = {
  ...BROWSER_HEADERS,
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
  'Sec-Fetch-Dest': 'image',
  'Sec-Fetch-Mode': 'no-cors',
};

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });

// ── Pools and photo cache (module-level, short-lived) ─────────────────────────
const pools = {
  linkedin: { cards: [], at: 0 },
  interpol: { cards: [], at: 0 },
};
const photoCache = new Map(); // key → { buffer, at }

function resetCaches() {
  pools.linkedin = { cards: [], at: 0 };
  pools.interpol = { cards: [], at: 0 };
  photoCache.clear();
}

// ── Pure helpers ──────────────────────────────────────────────────────────────

/** @param {unknown} raw */
function parseRounds(raw) {
  const value = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return DEFAULT_ROUNDS;
  return Math.min(MAX_ROUNDS, Math.max(MIN_ROUNDS, value));
}

/** @param {string | null | undefined} code */
function countryName(code) {
  if (!code) return null;
  const upper = String(code).toUpperCase();
  try {
    return REGION_NAMES.of(upper) || upper;
  } catch {
    return upper;
  }
}

/** @param {unknown} value */
function toTitleCase(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/(^|[\s'-])(\p{L})/gu, (match, prefix, letter) => prefix + letter.toUpperCase())
    .trim();
}

/**
 * Age from an Interpol `date_of_birth` (`YYYY/MM/DD`) or any Date-parsable value.
 * @param {string | Date | null | undefined} dob
 * @returns {number | null}
 */
function calcAge(dob) {
  if (!dob) return null;
  let date;
  const match = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(String(dob).trim());
  if (match) {
    date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  } else {
    date = new Date(dob);
  }
  if (Number.isNaN(date.getTime())) return null;

  const now = new Date();
  let age = now.getUTCFullYear() - date.getUTCFullYear();
  const hadBirthday =
    now.getUTCMonth() > date.getUTCMonth() ||
    (now.getUTCMonth() === date.getUTCMonth() && now.getUTCDate() >= date.getUTCDate());
  if (!hadBirthday) age -= 1;
  return age >= 0 && age < 120 ? age : null;
}

/**
 * @param {any} notice raw Interpol notice from the public API
 * @returns {null | { kind: 'interpol', name: string, nationality: string | null, age: number | null, entityId: string | null, noticeUrl: string | null, imagesHref: string }}
 */
function normalizeInterpolNotice(notice) {
  const links = notice?._links || {};
  const imagesHref = links.images?.href;
  if (!imagesHref || !links.thumbnail?.href) return null; // no photo → unusable for the game

  const name = [toTitleCase(notice.forename), toTitleCase(notice.name)].filter(Boolean).join(' ');
  if (!name) return null;

  const nationality = (Array.isArray(notice.nationalities) ? notice.nationalities : [])
    .map((code) => countryName(code))
    .filter(Boolean)
    .join(', ');

  return {
    kind: 'interpol',
    name,
    nationality: nationality || null,
    age: calcAge(notice.date_of_birth),
    entityId: notice.entity_id ? String(notice.entity_id) : null,
    noticeUrl: links.self?.href || null,
    imagesHref,
  };
}

/**
 * @param {any} user raw randomuser.me result
 * @returns {null | { kind: 'linkedin', name: string, nationality: string | null, age: number | null, photoUrl: string }}
 */
function normalizeRandomUser(user) {
  const name = [toTitleCase(user?.name?.first), toTitleCase(user?.name?.last)]
    .filter(Boolean)
    .join(' ');
  const photoUrl = user?.picture?.large;
  if (!name || !photoUrl) return null;

  const age = Number.isInteger(user?.dob?.age) ? user.dob.age : null;
  return { kind: 'linkedin', name, nationality: countryName(user?.nat), age, photoUrl };
}

/**
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string} keyFn
 * @returns {T[]}
 */
function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * @template T
 * @param {T[]} items
 * @param {() => number} rng
 * @returns {T[]}
 */
function shuffle(items, rng = Math.random) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Pick `rounds` cards, roughly half Interpol and half LinkedIn, never repeating
 * a card. Degrades gracefully when one pool is short.
 *
 * @param {{ linkedin?: any[], interpol?: any[], rounds?: number, rng?: () => number }} [options]
 */
function buildDeck({
  linkedin = [],
  interpol = [],
  rounds = DEFAULT_ROUNDS,
  rng = Math.random,
} = {}) {
  const linkedPool = shuffle(linkedin, rng);
  const interpolPool = shuffle(interpol, rng);
  const total = Math.min(rounds, linkedPool.length + interpolPool.length);
  if (total <= 0) return [];

  let interpolCount = Math.min(Math.round(total / 2), interpolPool.length);
  if (total >= 2 && interpolCount === 0 && interpolPool.length > 0) interpolCount = 1;
  if (total >= 2 && interpolCount === total && linkedPool.length > 0) interpolCount = total - 1;
  let linkedCount = total - interpolCount;
  if (linkedCount > linkedPool.length) {
    linkedCount = linkedPool.length;
    interpolCount = Math.min(interpolPool.length, total - linkedCount);
  }

  return shuffle(
    [...interpolPool.slice(0, interpolCount), ...linkedPool.slice(0, linkedCount)],
    rng
  );
}

/** @param {number} count @param {() => number} rng */
function pickDistinctPages(count, rng = Math.random) {
  const pages = new Set();
  const maxAttempts = Math.max(count * 20, 20);
  for (let attempt = 0; attempt < maxAttempts && pages.size < count; attempt += 1) {
    pages.add(1 + Math.floor(rng() * INTERPOL_MAX_PAGE));
  }
  return [...pages];
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<any>} worker
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

// ── Fetching ──────────────────────────────────────────────────────────────────

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {Record<string, string>} [headers]
 */
async function fetchJson(fetchImpl, url, headers = BROWSER_HEADERS) {
  const response = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} from ${new URL(url).host}`);
    /** @type {any} */ (error).status = response.status;
    throw error;
  }
  return response.json();
}

/**
 * @param {{ fetchImpl?: typeof fetch, force?: boolean }} [options]
 */
async function fetchLinkedInPool({ fetchImpl = fetch, force = false } = {}) {
  const now = Date.now();
  if (!force && pools.linkedin.cards.length && now - pools.linkedin.at < POOL_TTL_MS) {
    return pools.linkedin.cards;
  }

  try {
    const payload = await fetchJson(fetchImpl, RANDOMUSER_URL, { Accept: 'application/json' });
    const cards = uniqueBy(
      (payload?.results || []).map(normalizeRandomUser).filter(Boolean),
      (card) => `${card.name}|${card.photoUrl}`
    );
    if (!cards.length) throw new Error('randomuser.me returned no usable profiles');
    pools.linkedin = { cards, at: now };
    return cards;
  } catch (error) {
    if (pools.linkedin.cards.length) return pools.linkedin.cards;
    throw error;
  }
}

/**
 * @param {{ fetchImpl?: typeof fetch, force?: boolean, pages?: number, rng?: () => number }} [options]
 */
async function fetchInterpolPool({
  fetchImpl = fetch,
  force = false,
  pages = INTERPOL_PAGES_PER_REFRESH,
  rng = Math.random,
} = {}) {
  const now = Date.now();
  if (!force && pools.interpol.cards.length && now - pools.interpol.at < POOL_TTL_MS) {
    return pools.interpol.cards;
  }

  const pageNumbers = pickDistinctPages(pages, rng);
  const responses = await Promise.allSettled(
    pageNumbers.map((page) =>
      fetchJson(fetchImpl, `${INTERPOL_LIST_URL}?resultPerPage=${INTERPOL_PAGE_SIZE}&page=${page}`)
    )
  );

  const cards = [];
  let failure = null;
  for (const result of responses) {
    if (result.status === 'rejected') {
      failure = result.reason;
      continue;
    }
    for (const notice of result.value?._embedded?.notices || []) {
      const card = normalizeInterpolNotice(notice);
      if (card) cards.push(card);
    }
  }

  const deduped = uniqueBy(cards, (card) => card.entityId || card.name);
  if (!deduped.length) {
    if (pools.interpol.cards.length) return pools.interpol.cards;
    throw failure || new Error('Interpol returned no usable notices');
  }

  pools.interpol = { cards: deduped, at: now };
  return deduped;
}

/**
 * Both pools must contribute for the game to make sense; a dead source is an
 * error, not an all-LinkedIn round.
 *
 * @param {{ rounds?: number, fetchImpl?: typeof fetch, rng?: () => number, force?: boolean }} [options]
 */
async function loadDeck({
  rounds = DEFAULT_ROUNDS,
  fetchImpl = fetch,
  rng = Math.random,
  force = false,
} = {}) {
  const [linkedinResult, interpolResult] = await Promise.allSettled([
    fetchLinkedInPool({ fetchImpl, force }),
    fetchInterpolPool({ fetchImpl, force, rng }),
  ]);

  const linkedin = linkedinResult.status === 'fulfilled' ? linkedinResult.value : [];
  const interpol = interpolResult.status === 'fulfilled' ? interpolResult.value : [];
  if (!linkedin.length || !interpol.length) {
    const reasons = [linkedinResult, interpolResult]
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason?.message)
      .filter(Boolean);
    throw new Error(
      `Could not load the line-up right now${reasons.length ? ` (${reasons.join('; ')})` : ''}.`
    );
  }

  return buildDeck({ linkedin, interpol, rounds, rng });
}

/**
 * Download the photo bytes for a card (full Interpol picture, randomuser large
 * portrait). Returns null when the photo cannot be fetched — the caller swaps
 * the card out instead of posting a broken round.
 *
 * @param {any} card
 * @param {{ fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<Buffer | null>}
 */
async function fetchPhotoBuffer(card, { fetchImpl = fetch } = {}) {
  if (!card) return null;
  const cacheKey =
    card.kind === 'interpol' ? `interpol:${card.imagesHref}` : `linkedin:${card.photoUrl}`;
  const cached = photoCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PHOTO_TTL_MS) return cached.buffer;

  let buffer = null;
  try {
    if (card.kind === 'interpol') {
      const images = await fetchJson(fetchImpl, card.imagesHref, BROWSER_HEADERS);
      const pictureId = images?._embedded?.images?.[0]?.picture_id;
      if (pictureId) {
        const response = await fetchImpl(`${card.imagesHref}/${pictureId}`, {
          headers: IMAGE_HEADERS,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const type = String(response.headers?.get?.('content-type') || '');
        if (response.ok && type.startsWith('image/')) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length) buffer = bytes;
        }
      }
    } else if (card.kind === 'linkedin' && card.photoUrl) {
      const response = await fetchImpl(card.photoUrl, {
        headers: { Accept: 'image/*' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length) buffer = bytes;
      }
    }
  } catch (error) {
    console.error(`Linkpol photo fetch failed (${card.kind}): ${error.message}`);
    return null;
  }

  if (buffer) photoCache.set(cacheKey, { buffer, at: Date.now() });
  return buffer;
}

/**
 * Download photos for the deck (a few extra cards so a dead photo does not
 * shorten the game) and return up to `rounds` playable rounds.
 *
 * @param {any[]} cards
 * @param {{ rounds?: number, fetchImpl?: typeof fetch, concurrency?: number }} [options]
 * @returns {Promise<Array<{ card: any, buffer: Buffer }>>}
 */
async function prepareRounds(cards, { rounds, fetchImpl = fetch, concurrency = 4 } = {}) {
  const limit = Math.min(rounds || cards.length, cards.length);
  if (limit <= 0) return [];

  const candidates = cards.slice(0, Math.min(cards.length, limit + 4));
  const fetched = await mapWithConcurrency(candidates, concurrency, async (card) => {
    const buffer = await fetchPhotoBuffer(card, { fetchImpl });
    return buffer ? { card, buffer } : null;
  });
  return fetched.filter(Boolean).slice(0, limit);
}

// ── Message payloads ──────────────────────────────────────────────────────────

/** @param {Buffer} buffer */
function buildPhotoAttachment(buffer) {
  const isPng = buffer && buffer[0] === 0x89 && buffer[1] === 0x50;
  const name = isPng ? 'linkpol-photo.png' : 'linkpol-photo.jpg';
  return { name, attachment: new AttachmentBuilder(buffer, { name }) };
}

function buildAnswerRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('linkpol_linkedin')
      .setLabel('LinkedIn')
      .setEmoji('💼')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('linkpol_interpol')
      .setLabel('Interpol')
      .setEmoji('🚔')
      .setStyle(ButtonStyle.Danger)
  );
}

/**
 * Answer buttons locked in with the verdict (correct → green, wrong pick → red)
 * plus a Next / See results button.
 *
 * @param {{ guess: 'linkedin' | 'interpol', correctKind: 'linkedin' | 'interpol', last?: boolean }} options
 */
function buildAnsweredRow({ guess, correctKind, last = false }) {
  const make = (customId, label, emoji, kind) => {
    const button = new ButtonBuilder()
      .setCustomId(customId)
      .setLabel(label)
      .setEmoji(emoji)
      .setDisabled(true);
    if (kind === correctKind) return button.setStyle(ButtonStyle.Success);
    if (kind === guess) return button.setStyle(ButtonStyle.Danger);
    return button.setStyle(ButtonStyle.Secondary);
  };

  return new ActionRowBuilder().addComponents(
    make('linkpol_linkedin', 'LinkedIn', '💼', 'linkedin'),
    make('linkpol_interpol', 'Interpol', '🚔', 'interpol'),
    new ButtonBuilder()
      .setCustomId('linkpol_next')
      .setLabel(last ? 'See results' : 'Next person')
      .setEmoji('➡️')
      .setStyle(ButtonStyle.Secondary)
  );
}

function buildSummaryRow({ disabled = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('linkpol_again')
      .setLabel('Play again')
      .setEmoji('🔁')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled)
  );
}

/** @param {number | null | undefined} age */
function formatAge(age) {
  return age === null || age === undefined ? 'Unknown' : String(age);
}

function buildLoadingEmbed() {
  return new EmbedBuilder()
    .setColor(NEUTRAL_COLOR)
    .setTitle('💼 LinkedIn or 🚔 Interpol?')
    .setDescription('🔎 Pulling a fresh line-up…');
}

function buildErrorEmbed(message) {
  return new EmbedBuilder()
    .setColor(BAD_COLOR)
    .setTitle('💼 LinkedIn or 🚔 Interpol?')
    .setDescription(`❌ ${message}`);
}

/**
 * @param {{ card: any, round: number, rounds: number, score: { correct: number, answered: number }, photoName?: string }} options
 */
function buildPromptEmbed({ card, round, rounds, score, photoName = 'linkpol-photo.jpg' }) {
  return new EmbedBuilder()
    .setColor(NEUTRAL_COLOR)
    .setTitle('💼 LinkedIn or 🚔 Interpol?')
    .setDescription(
      'Look at the face and the details. Is this person a **LinkedIn professional** or on an **Interpol Red Notice**?'
    )
    .addFields(
      { name: 'Name', value: card.name, inline: true },
      { name: 'Nationality', value: card.nationality || 'Unknown', inline: true },
      { name: 'Age', value: formatAge(card.age), inline: true }
    )
    .setImage(`attachment://${photoName}`)
    .setFooter({ text: `Round ${round}/${rounds} · Score ${score.correct}/${score.answered}` });
}

/**
 * @param {{ card: any, round: number, rounds: number, score: { correct: number, answered: number }, guess: 'linkedin' | 'interpol', photoName?: string }} options
 */
function buildRevealEmbed({ card, round, rounds, score, guess, photoName = 'linkpol-photo.jpg' }) {
  const isLinkedIn = card.kind === 'linkedin';
  const correct = guess === card.kind;
  const guessed = guess === 'linkedin' ? '💼 LinkedIn' : '🚔 Interpol';
  const answer = isLinkedIn ? '💼 LinkedIn' : '🚔 Interpol';

  const lines = [
    `You guessed **${guessed}** — the answer is **${answer}**.`,
    isLinkedIn
      ? 'That is a sample LinkedIn-style profile (randomuser.me portrait), not a wanted notice.'
      : `That is a real **Interpol Red Notice**.${card.entityId ? ` Ref: \`${card.entityId}\`` : ''}`,
  ];
  if (!isLinkedIn && card.noticeUrl) lines.push(`[Interpol notice record](${card.noticeUrl})`);

  return new EmbedBuilder()
    .setColor(correct ? GOOD_COLOR : BAD_COLOR)
    .setTitle(correct ? '✅ Correct!' : '❌ Wrong guess!')
    .setDescription(lines.join('\n\n'))
    .addFields(
      { name: 'Name', value: card.name, inline: true },
      { name: 'Nationality', value: card.nationality || 'Unknown', inline: true },
      { name: 'Age', value: formatAge(card.age), inline: true }
    )
    .setImage(`attachment://${photoName}`)
    .setFooter({ text: `Round ${round}/${rounds} · Score ${score.correct}/${score.answered}` });
}

/** @param {{ correct: number, rounds: number }} options */
function buildSummaryEmbed({ correct, rounds }) {
  const pct = rounds > 0 ? Math.round((correct / rounds) * 100) : 0;
  let verdict;
  let color;
  if (pct === 100) {
    verdict = '🏆 Perfect! Interpol should hire you as an analyst.';
    color = GOOD_COLOR;
  } else if (pct >= 80) {
    verdict = '🔎 Sharp eye — you read people well.';
    color = GOOD_COLOR;
  } else if (pct >= 50) {
    verdict = '🤔 Not bad — the line between a resume and a rap sheet is thin.';
    color = 0xf1c40f;
  } else {
    verdict = "😅 Rough one — maybe don't become a profiler.";
    color = BAD_COLOR;
  }

  return new EmbedBuilder()
    .setColor(color)
    .setTitle('💼🚔 LinkedIn or Interpol — Results')
    .setDescription(`You scored **${correct}/${rounds}** (${pct}%).\n\n${verdict}`);
}

function buildTimeoutEmbed({ correct, answered }) {
  return new EmbedBuilder()
    .setColor(0x95a5a6)
    .setTitle('⏰ LinkedIn or Interpol — timed out')
    .setDescription(
      `Nobody answered in time. Score when the clock ran out: **${correct}/${answered}**.`
    );
}

module.exports = {
  DEFAULT_ROUNDS,
  MIN_ROUNDS,
  MAX_ROUNDS,
  parseRounds,
  countryName,
  toTitleCase,
  calcAge,
  normalizeInterpolNotice,
  normalizeRandomUser,
  shuffle,
  buildDeck,
  pickDistinctPages,
  mapWithConcurrency,
  fetchLinkedInPool,
  fetchInterpolPool,
  loadDeck,
  fetchPhotoBuffer,
  prepareRounds,
  resetCaches,
  buildPhotoAttachment,
  buildAnswerRow,
  buildAnsweredRow,
  buildSummaryRow,
  buildLoadingEmbed,
  buildErrorEmbed,
  buildPromptEmbed,
  buildRevealEmbed,
  buildSummaryEmbed,
  buildTimeoutEmbed,
};

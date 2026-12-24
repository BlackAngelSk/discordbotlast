// @ts-check
/**
 * GOG free-game lookups: the running limited-time giveaway and the
 * permanently-free catalogue.
 *
 * GOG has no public JSON endpoint for giveaways — `/giveaway/api/get` only ever
 * answers 404 and `/giveaway/status` needs the caller's session. The store client
 * reads the homepage instead: `<script id="gogcom-store-state"
 * type="application/json">` embeds every page section, and the giveaway is a
 * section typed `GIVEAWAY_SECTION` whose properties carry
 * `{ endDate, product: { slug, title, coverHorizontal } }`.
 *
 * Between giveaways that section is simply absent — that means "none right now".
 * A missing store state, or a listed section without its data entry, means the
 * page changed and is thrown as `StoreChangedError`: reading a broken parse as
 * "no giveaway" would silently miss every giveaway from then on.
 */

'use strict';

const {
  httpsGetJson,
  httpsGetText,
  BROWSER_REQUEST_HEADERS,
} = require('../steam/steamUpdateUtils');

const GOG_HOMEPAGE_URL = 'https://www.gog.com/en/';
const GOG_CATALOG_URL = 'https://catalog.gog.com/v1/catalog';
const STORE_STATE_PATTERN =
  /<script id="gogcom-store-state" type="application\/json">([\s\S]*?)<\/script>/;
const GIVEAWAY_SECTION_TYPE = 'GIVEAWAY_SECTION';
const REQUEST_TIMEOUT_MS = 20000;
const DEFAULT_COUNTRY_CODE = (process.env.GOG_STORE_CC || 'sk').toUpperCase();
const DEFAULT_CURRENCY_CODE = (process.env.GOG_STORE_CURRENCY || 'EUR').toUpperCase();
// The catalogue caps a page at 48 products.
const CATALOG_PAGE_LIMIT = 48;

class StoreChangedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreChangedError';
    this.code = 'STORE_CHANGED';
  }
}

/** @param {unknown} value */
function asRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return /** @type {Record<string, any>} */ (value);
}

/**
 * @param {Record<string, any>} source
 * @param {string[]} keys
 */
function readString(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** @param {string} slug */
function titleFromSlug(slug) {
  return slug
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Store-state keys are cache keys and can carry a query string suffix. */
function keyPath(key) {
  return String(key).split('?')[0];
}

/**
 * @param {Record<string, any>} state
 * @returns {Record<string, any>[] | null}
 */
function findPageSections(state) {
  for (const [key, entry] of Object.entries(state)) {
    if (!/\/v1\/pages\/[^/]+$/.test(keyPath(key))) continue;
    const sections = asRecord(asRecord(entry)?.body)?.sections;
    if (Array.isArray(sections)) {
      return sections.map(asRecord).filter((section) => section !== null);
    }
  }
  return null;
}

/**
 * @param {Record<string, any>} state
 * @param {string} sectionId
 */
function findSectionProperties(state, sectionId) {
  const key = Object.keys(state).find((candidate) =>
    keyPath(candidate).endsWith(`/sections/${sectionId}`)
  );
  return key ? asRecord(asRecord(state[key])?.body?.properties) : null;
}

/** @param {string} value */
function toIsoDate(value) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/**
 * Reads the running giveaway out of GOG's homepage store state.
 *
 * @param {string} html
 * @param {Date} [now]
 * @returns {{ slug: string, title: string, url: string, imageUrl: string | null, endDate: string | null } | null}
 */
function parseGiveawayFromHomepage(html, now = new Date()) {
  const match = STORE_STATE_PATTERN.exec(String(html || ''));
  if (!match) throw new StoreChangedError("GOG's homepage has no store state");

  /** @type {Record<string, any> | null} */
  let state;
  try {
    state = asRecord(JSON.parse(match[1]));
  } catch {
    throw new StoreChangedError("GOG's homepage store state is not valid JSON");
  }
  if (!state) throw new StoreChangedError("GOG's homepage store state is empty");

  const sections = findPageSections(state);
  if (!sections) throw new StoreChangedError("GOG's homepage lists no page sections");

  const sectionId = sections.find(
    (section) => section.sectionType === GIVEAWAY_SECTION_TYPE
  )?.sectionId;
  // No giveaway section = no giveaway running. This is the normal state between drops.
  if (typeof sectionId !== 'string') return null;

  const properties = findSectionProperties(state, sectionId);
  if (!properties) {
    throw new StoreChangedError("GOG's homepage lists a giveaway section without its data");
  }

  const product = asRecord(properties.product);
  if (!product) return null;

  const slug = readString(product, ['slug']);
  const title = readString(product, ['title']) || titleFromSlug(slug);
  if (!title) return null;

  const endDate =
    toIsoDate(readString(properties, ['endDate'])) ||
    toIsoDate(readString(product, ['endDate'])) ||
    null;
  // A giveaway that already ended is still in the state until the page is rebuilt.
  if (endDate && Date.parse(endDate) <= now.getTime()) return null;

  const imageUrl = readString(product, ['coverHorizontal', 'image', 'coverVertical']) || null;

  return {
    slug,
    title,
    url: slug ? `https://www.gog.com/en/game/${slug}` : 'https://www.gog.com/',
    imageUrl,
    endDate,
  };
}

/**
 * Fetches the currently running GOG giveaway, or null when none is running.
 *
 * @param {{ countryCode?: string, currencyCode?: string, now?: Date }} [options]
 */
async function fetchGiveaway({ countryCode, currencyCode, now } = {}) {
  const cc = (countryCode || DEFAULT_COUNTRY_CODE).toUpperCase();
  const currency = (currencyCode || DEFAULT_CURRENCY_CODE).toUpperCase();
  const url = `${GOG_HOMEPAGE_URL}?countryCode=${encodeURIComponent(
    cc
  )}&locale=en-US&currencyCode=${encodeURIComponent(currency)}`;

  const html = await httpsGetText(url, {
    headers: BROWSER_REQUEST_HEADERS,
    timeout: REQUEST_TIMEOUT_MS,
  });

  return parseGiveawayFromHomepage(html, now);
}

/** A demo is not a free game — the catalogue's free list is mostly demos. */
function isDemoTitle(title) {
  return /\bdemo\b/i.test(String(title || ''));
}

/**
 * Normalizes a catalog.gog.com payload into the free games worth showing.
 * Demos are dropped; anything still at 0.00 is permanently free or free-to-play.
 *
 * @param {any} payload
 */
function selectFreeGames(payload) {
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const seen = new Set();
  const games = [];

  for (const product of products) {
    const record = asRecord(product);
    if (!record) continue;

    const title = readString(record, ['title']);
    if (!title || isDemoTitle(title)) continue;

    const slug = readString(record, ['slug']);
    const key = String(record.id || slug || title);
    if (seen.has(key)) continue;
    seen.add(key);

    const storeLink = readString(record, ['storeLink']);
    games.push({
      id: key,
      title,
      slug,
      url: storeLink
        ? storeLink.startsWith('http')
          ? storeLink
          : `https://www.gog.com${storeLink}`
        : slug
          ? `https://www.gog.com/en/game/${slug}`
          : 'https://www.gog.com/en/games?priceRange=0,0',
      imageUrl: readString(record, ['coverHorizontal', 'coverVertical']) || null,
      price: readString(asRecord(record.price)?.finalMoney || {}, ['amount']) || '0.00',
      releaseDate: readString(record, ['releaseDate']) || null,
    });
  }

  return {
    total: Number(payload?.productCount) || games.length,
    games,
  };
}

/**
 * Fetches permanently free / free-to-play GOG games (not giveaways).
 *
 * @param {{ limit?: number, countryCode?: string, currencyCode?: string }} [options]
 */
async function fetchFreeGames({ limit = 20, countryCode, currencyCode } = {}) {
  const cc = (countryCode || DEFAULT_COUNTRY_CODE).toUpperCase();
  const currency = (currencyCode || DEFAULT_CURRENCY_CODE).toUpperCase();
  const pageLimit = Math.min(Math.max(Number(limit) || 20, 1), CATALOG_PAGE_LIMIT);

  const params = new URLSearchParams({
    limit: String(pageLimit),
    price: 'between:0,0',
    order: 'desc:trending',
    productType: 'in:game',
    locale: 'en-US',
    countryCode: cc,
    currencyCode: currency,
  });

  const payload = await httpsGetJson(`${GOG_CATALOG_URL}?${params.toString()}`, {
    headers: BROWSER_REQUEST_HEADERS,
    timeout: REQUEST_TIMEOUT_MS,
  });

  return selectFreeGames(payload);
}

/**
 * Announce key: the same game given away twice (rare, but GOG has re-run drops)
 * must re-announce, while the end date jittering between responses must not.
 *
 * @param {{ slug?: string, title?: string, endDate?: string | null }} giveaway
 */
function buildGiveawayKey(giveaway) {
  const id = giveaway?.slug || giveaway?.title || 'unknown';
  return `${id}:${giveaway?.endDate || 'no-end'}`;
}

module.exports = {
  StoreChangedError,
  parseGiveawayFromHomepage,
  fetchGiveaway,
  fetchFreeGames,
  selectFreeGames,
  isDemoTitle,
  buildGiveawayKey,
  GOG_HOMEPAGE_URL,
  GOG_CATALOG_URL,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_CURRENCY_CODE,
};

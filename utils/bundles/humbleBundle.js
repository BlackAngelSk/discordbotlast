/**
 * Humble Bundle listing: which bundles are live right now and how long they
 * have left.
 *
 * Humble has no public API (the old /api/v1 endpoints are gone since the Ziff
 * Davis migration), so this reads the public bundle pages and pulls the
 * `bundlePage` object out of the React Server Components payload, which carries
 * the real `endDate` / `startDate` for each bundle.
 *
 * Note: humblebundle.com's robots.txt asks that automated clients not scrape.
 * This module therefore keeps the volume minimal — one request per category
 * page and one per bundle, cached for 30 min / 6 h respectively — and never
 * retries in a tight loop.
 */
'use strict';

const { EmbedBuilder } = require('discord.js');
const { httpsGetTextWithRetry, BROWSER_REQUEST_HEADERS } = require('../steam/steamUpdateUtils');

const BASE_URL = 'https://www.humblebundle.com';
const BUNDLE_TYPES = ['games', 'books', 'software'];
const TYPE_COLORS = { games: 0xcc2929, books: 0x1f6feb, software: 0x2ea043 };
const TYPE_LABELS = { games: 'Games', books: 'Books & Comics', software: 'Software' };
// Shown on each embed so a mixed "all" list still says what kind of bundle it is.
const TYPE_BUNDLE_LABELS = {
  games: 'Game bundle',
  books: 'Book bundle',
  software: 'Software bundle',
};
const TYPE_EMOJI = { games: '🎮', books: '📚', software: '💻' };
const TYPE_ITEM_LABELS = {
  games: 'Games & prices',
  books: 'Items & prices',
  software: 'Items & prices',
};
const DEFAULT_TYPE = 'games';

const REQUEST_TIMEOUT_MS = 25000;
const LISTING_TTL_MS = 30 * 60 * 1000;
const DETAIL_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CONCURRENCY = 4;
// Even an explicit refresh waits this long, so a double-clicked button or two
// admins running the command at once cannot hammer humblebundle.com.
const MIN_FORCE_INTERVAL_MS = 60 * 1000;

const listingCache = new Map(); // type -> { at, slugs }
const detailCache = new Map(); // slug -> { at, page }

/**
 * React streams its payload as `self.__next_f.push([1,"..."])` chunks; joining
 * the strings reproduces the RSC document, which is where the bundle JSON lives.
 */
function decodeNextPayload(html) {
  const chunks = [];
  const pattern = /self\.__next_f\.push\((.*?)\)<\/script>/gs;
  let match;

  while ((match = pattern.exec(String(html || ''))) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
        chunks.push(parsed[1]);
      }
    } catch {
      // A malformed chunk should not abort the whole page.
    }
  }

  return chunks.join('');
}

/**
 * Parse the JSON object that starts at `startIndex` by matching braces while
 * respecting string literals and escapes.
 */
function parseJsonObjectAt(text, startIndex) {
  if (text[startIndex] !== '{') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;

      if (depth === 0) {
        try {
          return JSON.parse(text.slice(startIndex, index + 1));
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/** Pull the `bundlePage` object (title, endDate, startDate, value…) from a page. */
function extractBundlePage(html) {
  const payload = decodeNextPayload(html);
  const marker = '"bundlePage":';
  const markerIndex = payload.indexOf(marker);

  if (markerIndex === -1) return null;

  return parseJsonObjectAt(payload, markerIndex + marker.length);
}

/** Bundle slugs linked from a category page (/games, /books, /software). */
function extractBundleSlugs(html, type = DEFAULT_TYPE) {
  const pattern = new RegExp(`href="/${type}/([a-z0-9-]+)"`, 'gi');
  const slugs = new Set();
  let match;

  while ((match = pattern.exec(String(html || ''))) !== null) {
    slugs.add(match[1].toLowerCase());
  }

  return [...slugs];
}

function truncate(value, max) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `▰▰▰▱▱▱▱▱` — how much of the sale window is left. */
function progressBar(fraction, segments = 8) {
  const safe = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;

  // Keep one segment lit while any time is left: a bundle in its last hours on a
  // two-week sale would otherwise round down to a fully empty bar.
  const filled = safe > 0 ? Math.max(1, Math.round(safe * segments)) : 0;

  return '█'.repeat(filled) + '░'.repeat(Math.max(0, segments - filled));
}

/**
 * Time left as a share of a one-week horizon, so the bar reads "how much longer
 * is this up" instead of shrinking to nothing on a long-running bundle.
 */
function timeFraction(bundle, horizonMs = 7 * 24 * 60 * 60 * 1000) {
  if (!bundle || typeof bundle.remainingMs !== 'number' || bundle.remainingMs <= 0) return 0;

  return Math.min(1, bundle.remainingMs / horizonMs);
}

/** Split a list into pages of `perPage` (always returns at least one page). */
function paginate(items, perPage = 5) {
  const size = Math.max(1, Math.floor(perPage));
  const list = Array.isArray(items) ? items : [];
  const pages = [];

  for (let index = 0; index < list.length; index += size) {
    pages.push(list.slice(index, index + size));
  }

  return pages.length > 0 ? pages : [[]];
}

/**
 * One embed field for a bundle: index, name, remaining-time bar, headline,
 * value and a link.
 */
function buildBundleCard(bundle, index, { soonMs = 24 * 60 * 60 * 1000 } = {}) {
  const endingSoon =
    typeof bundle.remainingMs === 'number' &&
    bundle.remainingMs > 0 &&
    bundle.remainingMs <= soonMs;

  const name = `${index + 1}. ${endingSoon ? '⏰ ' : ''}${truncate(bundle.title, 200)}`;
  const lines = [];

  if (bundle.endDate) {
    const unix = Math.floor(bundle.endDate.getTime() / 1000);
    lines.push(
      `${progressBar(timeFraction(bundle))} **${formatRemaining(bundle.remainingMs)}** left · ends <t:${unix}:d>`
    );
  } else {
    lines.push('████████ **No end date announced**');
  }

  if (bundle.headline) {
    lines.push(`*${truncate(bundle.headline, 140)}*`);
  }

  const meta = [];
  if (bundle.value) {
    meta.push(
      `💵 ${Number(bundle.value.amount).toLocaleString('en-US')} ${bundle.value.currency} worth`
    );
  }
  meta.push(`[Open bundle](${bundle.url})`);
  lines.push(meta.join(' · '));

  return { name, value: truncate(lines.join('\n'), 1024) };
}

/**
 * One embed for one bundle — used by the browse command (one embed per bundle)
 * and by the channel alerts.
 *
 * @param {object} bundle
 * @param {{ index?: number|null, titleOverride?: string|null, soonMs?: number }} [options]
 */
function buildBundleEmbed(
  bundle,
  { index = null, titleOverride = null, soonMs = 24 * 60 * 60 * 1000, showType = false } = {}
) {
  const endingSoon =
    typeof bundle.remainingMs === 'number' &&
    bundle.remainingMs > 0 &&
    bundle.remainingMs <= soonMs;

  const heading = `${index === null ? '' : `${index + 1}. `}${endingSoon ? '⏰' : '🎁'} ${bundle.title}`;

  const embed = new EmbedBuilder()
    .setColor(TYPE_COLORS[bundle.type] || TYPE_COLORS.games)
    .setTitle(truncate(titleOverride || heading, 256))
    .setURL(bundle.url)
    .setDescription(buildBundleCard(bundle, 0, { soonMs }).value)
    .setTimestamp();

  const priceFields = buildBundlePriceFields(bundle);
  if (priceFields.length > 0) embed.addFields(priceFields);

  if (showType) {
    const label = TYPE_BUNDLE_LABELS[bundle.type] || TYPE_BUNDLE_LABELS.games;
    const emoji = TYPE_EMOJI[bundle.type] || TYPE_EMOJI.games;
    embed.setAuthor({ name: `${emoji} ${label}` });
  }

  if (bundle.image) embed.setImage(bundle.image);
  else if (bundle.logo) embed.setThumbnail(bundle.logo);

  return embed;
}

/**
 * Split embeds into messages Discord will accept: at most 10 embeds and about
 * 5500 characters of embed JSON per message.
 */
function chunkEmbeds(embeds, { maxEmbeds = 10, maxChars = 5500 } = {}) {
  const chunks = [];
  let current = [];
  let size = 0;

  for (const embed of embeds) {
    const cost = JSON.stringify(embed?.data ?? embed).length;

    if (current.length > 0 && (current.length >= maxEmbeds || size + cost > maxChars)) {
      chunks.push(current);
      current = [];
      size = 0;
    }

    current.push(embed);
    size += cost;
  }

  if (current.length > 0) chunks.push(current);
  return chunks.length > 0 ? chunks : [[]];
}

/**
 * Daily digest (or a manual browse) with one embed per bundle. Every embed
 * carries the tier prices and each item's MSRP via buildBundleEmbed().
 *
 * `compact` packs one field per bundle into a few embeds instead of one embed
 * per bundle; the daily channel digest uses it to keep the post small while
 * still listing every game and price.
 *
 * @param {object[]} bundles
 * @param {{ types?: string[], fetchedAt?: string, title?: string, note?: string|null, compact?: boolean }} [options]
 */
function buildDigestPayloads(
  bundles,
  {
    types = [DEFAULT_TYPE],
    fetchedAt = new Date().toISOString(),
    title = 'Daily Humble Bundle update',
    note = null,
    compact = false,
  } = {}
) {
  const list = Array.isArray(bundles) ? bundles : [];
  const typeText =
    types.length === BUNDLE_TYPES.length
      ? 'all types'
      : types.map((type) => TYPE_LABELS[type] || type).join(' + ');

  const embeds = compact
    ? buildCompactDigestEmbeds(list, title)
    : list.map((bundle, index) => buildBundleEmbed(bundle, { index, showType: types.length > 1 }));

  if (embeds.length === 0) {
    embeds.push(
      new EmbedBuilder()
        .setColor(0x4e5058)
        .setTitle(title)
        .setDescription('📭 No active bundles in this category right now.')
    );
  } else {
    embeds[embeds.length - 1].setFooter({
      text: `${title} · ${list.length} bundle(s) · ${typeText} · updated ${new Date(
        fetchedAt
      ).toLocaleString('en-GB')}`,
    });
  }

  const header = [`🎁 **${title}**`, `**${list.length}** active`, typeText, note]
    .filter(Boolean)
    .join(' · ');

  return chunkEmbeds(embeds).map((chunk, index) => ({
    ...(index === 0 ? { content: header } : {}),
    embeds: chunk,
  }));
}

/** One compact field for a bundle: tier prices + every game's price. */
function buildCompactBundleField(bundle) {
  const lines = [];
  const typeEmoji = TYPE_EMOJI[bundle.type] || '🎁';

  if (bundle.endDate) {
    const unix = Math.floor(bundle.endDate.getTime() / 1000);
    lines.push(`⏳ **${formatRemaining(bundle.remainingMs)}** left · ends <t:${unix}:d>`);
  } else {
    lines.push('⏳ No end date announced');
  }

  const tiers = Array.isArray(bundle.tiers) ? bundle.tiers : [];
  if (tiers.length > 0) {
    const prices = tiers.map((tier) => formatMoney(tier.price) || 'price not listed');
    lines.push(`💳 ${prices.join(' / ')}`);
  }

  const items = Array.isArray(bundle.items) ? bundle.items : [];
  if (items.length > 0) {
    const parts = [];
    let length = 0;
    for (const item of items) {
      const price = formatMoney(item.msrp);
      const part = `${item.title}${price ? ` (${price})` : ''}`;
      if (length + part.length + 3 > 850 && parts.length > 0) break;
      parts.push(part);
      length += part.length + 3;
    }
    const omitted = items.length - parts.length;
    lines.push(`🎮 ${parts.join(' · ')}${omitted > 0 ? ` … +${omitted} more` : ''}`);
  }

  lines.push(`[Open bundle](${bundle.url})`);

  return {
    name: `${typeEmoji} ${truncate(bundle.title, 240)}`,
    value: truncate(lines.join('\n'), 1024),
    inline: false,
  };
}

/** Pack compact bundle fields into embeds that stay under Discord's limits. */
function buildCompactDigestEmbeds(bundles, title) {
  const list = Array.isArray(bundles) ? bundles : [];
  if (list.length === 0) return [];

  const embeds = [];
  let fields = [];
  let chars = 0;

  const flush = () => {
    if (fields.length === 0) return;
    const embed = new EmbedBuilder().setColor(0xcc2929).setTitle(title).addFields(fields);
    embeds.push(embed);
    fields = [];
    chars = 0;
  };

  for (const bundle of list) {
    const field = buildCompactBundleField(bundle);
    const cost = field.name.length + field.value.length;
    if (fields.length > 0 && (fields.length >= 24 || chars + cost > 4800)) flush();
    fields.push(field);
    chars += cost;
  }

  flush();
  return embeds;
}

function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'ended';

  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** `{ amount: 19.99, currencyCode: 'USD' }` -> `$19.99` (best effort). */
function formatMoney(money) {
  if (!money || !Number.isFinite(Number(money.amount))) return null;

  const amount = Number(money.amount);
  const currency = String(money.currency || 'USD').toUpperCase();

  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** Normalise Humble's money objects; tolerate missing/odd values. */
function normalizeMoney(money) {
  if (!money || typeof money !== 'object') return null;

  const amount = Number(money.amount);
  if (!Number.isFinite(amount)) return null;

  return {
    amount,
    currency: String(money.currencyCode || money.currency || 'USD').toUpperCase(),
  };
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null;

  const title = String(item.title || '').trim();
  if (!title) return null;

  return {
    title,
    msrp: normalizeMoney(item.msrp),
    platforms: Array.isArray(item.platforms) ? item.platforms : [],
    delivery: Array.isArray(item.deliveryMethods) ? item.deliveryMethods : [],
  };
}

/**
 * Humble's `tiers` are cumulative but their `bundleItems` arrays can contain
 * holes (`undefined`) and only list the new items for that tier. Build a
 * cumulative item list per tier so "Tier 2 · 12 items" is truthful.
 */
function normalizeTiers(rawTiers) {
  if (!Array.isArray(rawTiers)) return [];

  const cumulative = [];
  const seen = new Set();

  return rawTiers.map((raw, index) => {
    const ownItems = (Array.isArray(raw?.bundleItems) ? raw.bundleItems : [])
      .map(normalizeItem)
      .filter(Boolean);

    for (const item of ownItems) {
      const key = item.title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        cumulative.push(item);
      }
    }

    return {
      id: raw?.id ?? String(index + 1),
      name: raw?.name || `Tier ${index + 1}`,
      price: normalizeMoney(raw?.price),
      items: ownItems,
      cumulativeItems: cumulative.slice(),
    };
  });
}

function uniqueItems(tiers) {
  const seen = new Set();
  const items = [];

  for (const tier of tiers) {
    for (const item of tier.cumulativeItems || []) {
      const key = item.title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        items.push(item);
      }
    }
  }

  return items;
}

/** Split long item lines into Discord-safe field values (<= 1024 chars). */
function chunkLines(lines, maxChars = 1000) {
  const chunks = [];
  let current = [];
  let size = 0;

  for (const line of lines) {
    const cost = String(line).length + 1;
    if (current.length > 0 && size + cost > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += cost;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Tier prices and per-item MSRP. Humble exposes the localized bundle price on
 * each tier and a USD MSRP on each item; show both instead of only the
 * headline "worth" total.
 */
function buildBundlePriceFields(bundle) {
  const fields = [];
  const tiers = Array.isArray(bundle?.tiers) ? bundle.tiers : [];

  if (tiers.length > 0) {
    const lines = tiers.map((tier, index) => {
      const price = formatMoney(tier.price);
      const count = (tier.cumulativeItems || tier.items || []).length;
      const label = tier.name || `Tier ${index + 1}`;
      const countLabel = count > 0 ? ` · ${count} item${count === 1 ? '' : 's'}` : '';
      return `• ${price ? `**${price}**` : 'price not listed'} — ${label}${countLabel}`;
    });
    fields.push({
      name: '💳 Bundle prices',
      value: truncate(lines.join('\n'), 900),
      inline: false,
    });
  }

  const items = Array.isArray(bundle?.items) ? bundle.items : [];
  if (items.length > 0) {
    const lines = items.map((item) => {
      const price = formatMoney(item.msrp);
      return `• ${truncate(item.title, 90)}${price ? ` — MSRP **${price}**` : ''}`;
    });
    const chunks = chunkLines(lines, 900).slice(0, 3);
    const label = TYPE_ITEM_LABELS[bundle.type] || 'Items & prices';
    let shown = 0;

    chunks.forEach((chunk, index) => {
      let value = chunk.join('\n');
      shown += chunk.length;
      if (index === chunks.length - 1 && shown < lines.length) {
        value += `\n… +${lines.length - shown} more`;
      }
      fields.push({
        name: chunks.length > 1 ? `${label} (${index + 1}/${chunks.length})` : label,
        value: truncate(value, 900),
        inline: false,
      });
    });
  }

  return fields;
}

function normalizeBundle(page, type) {
  if (!page || !page.slug) return null;

  const endDate = page.endDate ? new Date(page.endDate) : null;
  const startDate = page.startDate ? new Date(page.startDate) : null;
  const validEnd = endDate && !Number.isNaN(endDate.getTime()) ? endDate : null;
  const tiers = normalizeTiers(page.tiers);
  const items = uniqueItems(tiers);

  return {
    slug: page.slug,
    type: page.bundleType || type,
    title: page.title || page.slug,
    headline: page.headline || '',
    url: `${BASE_URL}/${type}/${page.slug}`,
    startDate: startDate && !Number.isNaN(startDate.getTime()) ? startDate : null,
    endDate: validEnd,
    remainingMs: validEnd ? validEnd.getTime() - Date.now() : null,
    ended: Boolean(validEnd && validEnd.getTime() <= Date.now()),
    value: normalizeMoney(page.value),
    totalItems: Number(page.totalItems) || items.length,
    tiers,
    items,
    // thumbnailImageUrl is the wide 1200×628 banner; logoImageUrl is the
    // transparent wordmark. Use the banner as the embed image and the wordmark
    // as the small thumbnail.
    image: page.thumbnailImageUrl || page.logoImageUrl || null,
    logo: page.logoImageUrl || null,
  };
}

function sortBundles(bundles) {
  return bundles.slice().sort((left, right) => {
    if (left.ended !== right.ended) return left.ended ? 1 : -1;

    const leftEnd = left.endDate ? left.endDate.getTime() : Number.MAX_SAFE_INTEGER;
    const rightEnd = right.endDate ? right.endDate.getTime() : Number.MAX_SAFE_INTEGER;

    return leftEnd - rightEnd;
  });
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

async function fetchListing(type, { force = false } = {}) {
  const cached = listingCache.get(type);
  const age = cached ? Date.now() - cached.at : Infinity;
  const usableCache = Boolean(cached) && age < LISTING_TTL_MS;
  const forceAllowed = force && age >= MIN_FORCE_INTERVAL_MS;

  if (usableCache && !forceAllowed) {
    return { slugs: cached.slugs, cached: true };
  }

  const html = await httpsGetTextWithRetry(`${BASE_URL}/${type}`, {
    timeout: REQUEST_TIMEOUT_MS,
    headers: BROWSER_REQUEST_HEADERS,
  });

  const slugs = extractBundleSlugs(html, type);
  listingCache.set(type, { at: Date.now(), slugs });

  return { slugs, cached: false };
}

async function fetchDetail(slug, type, { force = false } = {}) {
  const cached = detailCache.get(slug);
  const age = cached ? Date.now() - cached.at : Infinity;
  const usableCache = Boolean(cached) && age < DETAIL_TTL_MS;
  const forceAllowed = force && age >= MIN_FORCE_INTERVAL_MS;

  if (usableCache && !forceAllowed) {
    return cached.page;
  }

  const html = await httpsGetTextWithRetry(`${BASE_URL}/${type}/${slug}`, {
    timeout: REQUEST_TIMEOUT_MS,
    headers: BROWSER_REQUEST_HEADERS,
  });

  const page = extractBundlePage(html);
  if (!page) {
    throw new Error('bundle details missing from page');
  }

  detailCache.set(slug, { at: Date.now(), page });
  return page;
}

/**
 * Current Humble bundles with their remaining time.
 *
 * @param {{ types?: string[], force?: boolean, includeEnded?: boolean }} [options]
 * @returns {Promise<{ bundles: object[], fetchedAt: string, failed: string[], types: string[] }>}
 */
async function getHumbleBundles({
  types = [DEFAULT_TYPE],
  force = false,
  includeEnded = false,
} = {}) {
  const requested = (Array.isArray(types) ? types : [types])
    .map((type) => String(type || '').toLowerCase())
    .filter((type) => BUNDLE_TYPES.includes(type));

  const activeTypes = requested.length > 0 ? [...new Set(requested)] : [DEFAULT_TYPE];
  const failed = [];
  const targets = [];

  for (const type of activeTypes) {
    try {
      const { slugs } = await fetchListing(type, { force });
      for (const slug of slugs) {
        targets.push({ slug, type });
      }
    } catch (error) {
      failed.push(`${type}: ${error.message || error}`);
    }
  }

  if (targets.length === 0 && failed.length === activeTypes.length) {
    throw new Error(`Could not load Humble Bundle listings (${failed.join('; ')})`);
  }

  const bundles = await mapWithConcurrency(targets, MAX_CONCURRENCY, async ({ slug, type }) => {
    try {
      const page = await fetchDetail(slug, type, { force });
      return normalizeBundle(page, type);
    } catch (error) {
      failed.push(`${slug}: ${error.message || error}`);
      return null;
    }
  });

  const usable = bundles.filter(Boolean).filter((bundle) => includeEnded || !bundle.ended);

  return {
    bundles: sortBundles(usable),
    fetchedAt: new Date().toISOString(),
    failed,
    types: activeTypes,
  };
}

/**
 * Fit bundle cards into one Discord embed: respects the 25-field cap and the
 * ~6000-character embed limit, returning how many were left out.
 *
 * @param {object[]} items
 * @param {{ maxFields?: number, charBudget?: number, baseChars?: number, format: (item: object) => { name: string, value: string } }} options
 */
function fitFields(items, { maxFields = 24, charBudget = 4700, baseChars = 0, format } = {}) {
  const fields = [];
  let used = baseChars;

  for (const item of items) {
    if (fields.length >= maxFields) break;

    const field = format(item);
    const cost = String(field.name).length + String(field.value).length;

    if (used + cost > charBudget) break;

    used += cost;
    fields.push(field);
  }

  return { fields, remaining: items.length - fields.length };
}

function clearHumbleCache() {
  listingCache.clear();
  detailCache.clear();
}

module.exports = {
  BUNDLE_TYPES,
  DEFAULT_TYPE,
  decodeNextPayload,
  parseJsonObjectAt,
  extractBundlePage,
  extractBundleSlugs,
  formatRemaining,
  formatMoney,
  normalizeMoney,
  normalizeTiers,
  buildBundlePriceFields,
  progressBar,
  timeFraction,
  paginate,
  buildBundleCard,
  buildBundleEmbed,
  buildDigestPayloads,
  chunkEmbeds,
  TYPE_COLORS,
  TYPE_BUNDLE_LABELS,
  TYPE_LABELS,
  TYPE_ITEM_LABELS,
  truncate,
  normalizeBundle,
  sortBundles,
  getHumbleBundles,
  MIN_FORCE_INTERVAL_MS,
  fitFields,
  clearHumbleCache,
};

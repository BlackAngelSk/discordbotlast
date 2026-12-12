/**
 * Steam wishlist price watcher.
 *
 * Users add an app (`!watch add 1091500 19.99`) and the manager polls Steam's
 * public `api/appdetails` endpoint, DMing when the price drops below the last
 * seen price or reaches the user's target. State lives in
 * `data/steamWishlist.json`; one request per unique app per cycle, with the
 * same provider-backoff shape as the game-update tracker.
 */

'use strict';

const fs = require('fs').promises;
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { httpsGetJson } = require('./steamUpdateUtils');
const { formatCents, DEFAULT_REGION, steamHeaderImageUrl } = require('./steamSaleDeals');

const DATA_FILE = process.env.STEAM_WISHLIST_DATA_FILE
  ? path.resolve(process.env.STEAM_WISHLIST_DATA_FILE)
  : path.join(__dirname, '..', '..', 'data', 'steamWishlist.json');

const STORE_APP_URL = (appId) => `https://store.steampowered.com/app/${appId}/`;
const APPDETAILS_URL = (appId, region) =>
  `https://store.steampowered.com/api/appdetails?appids=${appId}&cc=${region}&filters=basic,price_overview`;
const STORESEARCH_URL = (term, region) =>
  `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(
    term
  )}&l=english&cc=${region}`;

const DEFAULT_INTERVAL_MINUTES = 60;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 1440;
const DEFAULT_MAX_WATCHES = 25;
const MAX_WATCHES_LIMIT = 100;
const INITIAL_POLL_DELAY_MS = 90 * 1000;
const REQUEST_SPACING_MS = 400;
const PRICE_CACHE_TTL_MS = 5 * 60 * 1000;
const HEALTH_REMINDER_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [
  30 * 60 * 1000,
  60 * 60 * 1000,
  2 * 60 * 60 * 1000,
  4 * 60 * 60 * 1000,
  8 * 60 * 60 * 1000,
  12 * 60 * 60 * 1000,
];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getPollIntervalMs(env = process.env) {
  const minutes = Number(env.STEAM_WISHLIST_INTERVAL_MINUTES);
  const normalized = Number.isFinite(minutes) ? minutes : DEFAULT_INTERVAL_MINUTES;
  return clamp(normalized, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES) * 60 * 1000;
}

function getMaxWatchesPerUser(env = process.env) {
  const limit = Number(env.STEAM_WISHLIST_MAX_PER_USER);
  const normalized = Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_MAX_WATCHES;
  return clamp(normalized, 1, MAX_WATCHES_LIMIT);
}

/**
 * Accepts a bare app id, a Steam store link or a `steam://store/<id>` URL.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeAppId(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;

  if (/^\d{1,10}$/.test(text)) {
    return String(Number(text));
  }

  const urlMatch = text.match(
    /(?:store\.steampowered\.com|steamcommunity\.com)\/app\/(\d{1,10})(?:[/?#]|$)/i
  );
  if (urlMatch) return String(Number(urlMatch[1]));

  const protocolMatch = text.match(/^steam:\/\/store\/(\d{1,10})(?:[/?#]|$)/i);
  if (protocolMatch) return String(Number(protocolMatch[1]));

  return null;
}

/**
 * Parses `19.99`, `19,99`, `€19.99` or `19` into a positive amount.
 * Empty input means "no target" and returns null; invalid input returns NaN.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseTargetPrice(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;

  const text = String(value).replace(/\s/g, '').replace(/[€$£]/g, '').replace(',', '.');

  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return NaN;

  const amount = Number(text);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) return NaN;

  return Math.round(amount * 100) / 100;
}

/**
 * Turns Steam's `price_overview` into a comparable shape. A free game has no
 * `price_overview`, so `is_free` becomes a zero price instead of "unknown".
 * @param {any} data
 */
function parsePriceOverview(data) {
  const po = data?.price_overview;
  const final = Number(po?.final);

  if (po && Number.isFinite(final)) {
    const initial = Number(po.initial);
    const normalizedInitial = Number.isFinite(initial) ? initial / 100 : final / 100;
    return {
      final: final / 100,
      initial: normalizedInitial,
      discountPercent: Number(po.discount_percent) || 0,
      currency: String(po.currency || '').toUpperCase() || null,
      free: final === 0 && normalizedInitial > 0,
      available: true,
    };
  }

  if (data?.is_free === true) {
    return {
      final: 0,
      initial: 0,
      discountPercent: 0,
      currency: null,
      free: true,
      available: true,
    };
  }

  return null;
}

/**
 * @param {number} amount
 * @param {string | null} currency
 */
function formatPrice(amount, currency) {
  if (amount === null || amount === undefined || amount === '') return '—';
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  if (value <= 0) return 'Free';
  if (!currency) return value.toFixed(2);

  return formatCents(Math.round(value * 100), currency) || `${value.toFixed(2)} ${currency}`;
}

/**
 * A watch alerts on any drop, or when it reaches the target — but never twice
 * for the same price.
 * @param {{ previousPrice: number | null, currentPrice: number, targetPrice?: number | null, lastNotifiedPrice?: number | null }} input
 */
function shouldNotifyPriceChange({
  previousPrice,
  currentPrice,
  targetPrice = null,
  lastNotifiedPrice = null,
}) {
  if (!Number.isFinite(currentPrice)) return false;
  if (!Number.isFinite(previousPrice)) return false;

  const dropped = currentPrice < previousPrice;
  const belowTarget = Number.isFinite(targetPrice) && currentPrice <= targetPrice;
  if (!dropped && !belowTarget) return false;

  if (Number.isFinite(lastNotifiedPrice) && currentPrice >= lastNotifiedPrice) {
    return false;
  }

  return true;
}

/**
 * @param {string} appId
 * @param {{ region?: string, fetchJson?: (url: string) => Promise<any> }} [options]
 */
async function fetchAppPrice(appId, { region = DEFAULT_REGION, fetchJson = httpsGetJson } = {}) {
  const json = await fetchJson(APPDETAILS_URL(appId, region));
  const entry = json?.[appId];

  if (!entry?.success || !entry?.data) {
    throw new Error(`Steam app ${appId} is unavailable`);
  }

  return {
    appId,
    name: String(entry.data.name || `App ${appId}`),
    price: parsePriceOverview(entry.data),
  };
}

/**
 * @param {string} term
 * @param {{ region?: string, fetchJson?: (url: string) => Promise<any> }} [options]
 */
async function searchApps(term, { region = DEFAULT_REGION, fetchJson = httpsGetJson } = {}) {
  const json = await fetchJson(STORESEARCH_URL(term, region));
  const items = Array.isArray(json?.items) ? json.items : [];

  return items.slice(0, 5).map((item) => {
    const final = Number(item.price?.final);
    const initial = Number(item.price?.initial);
    const hasPrice = Number.isFinite(final);

    return {
      appId: String(item.id),
      name: String(item.name || `App ${item.id}`),
      price: hasPrice
        ? {
            final: final / 100,
            initial: Number.isFinite(initial) ? initial / 100 : final / 100,
            discountPercent:
              Number.isFinite(initial) && initial > 0 ? Math.round((1 - final / initial) * 100) : 0,
            currency: String(item.price?.currency || '').toUpperCase() || null,
          }
        : null,
    };
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * @param {any} watch
 * @returns {any | null}
 */
function normalizeWatch(watch) {
  const appId = normalizeAppId(watch?.appId);
  if (!appId) return null;

  const targetPrice = finiteOrNull(watch?.targetPrice);
  const lastPrice = finiteOrNull(watch?.lastPrice);
  const lastNotifiedPrice = finiteOrNull(watch?.lastNotifiedPrice);

  return {
    appId,
    name: String(watch?.name || `App ${appId}`).slice(0, 200),
    targetPrice:
      targetPrice !== null && targetPrice > 0 ? Math.round(targetPrice * 100) / 100 : null,
    currency: String(watch?.currency || '').toUpperCase() || null,
    lastPrice: lastPrice !== null && lastPrice >= 0 ? lastPrice : null,
    lastDiscount: Number.isFinite(Number(watch?.lastDiscount))
      ? clamp(Math.round(Number(watch.lastDiscount)), 0, 100)
      : 0,
    lastNotifiedPrice:
      lastNotifiedPrice !== null && lastNotifiedPrice >= 0 ? lastNotifiedPrice : null,
    lastCheckedAt: watch?.lastCheckedAt || null,
    lastNotifiedAt: watch?.lastNotifiedAt || null,
    addedAt: watch?.addedAt || null,
    guildId: watch?.guildId ? String(watch.guildId) : null,
    channelId: watch?.channelId ? String(watch.channelId) : null,
  };
}

/**
 * @param {any} watch
 * @param {{ previousPrice: number, price: any }} change
 */
function buildPriceEmbed(watch, { previousPrice, price }) {
  const discount = price.discountPercent > 0 ? ` (-${price.discountPercent}%)` : '';
  const lines = [
    `**${formatPrice(previousPrice, price.currency)} → ${formatPrice(
      price.final,
      price.currency
    )}**${discount}`,
  ];

  if (Number.isFinite(watch.targetPrice)) {
    lines.push(`Your target: ${formatPrice(watch.targetPrice, price.currency)}`);
  }
  if (price.free) {
    lines.push('It is free to keep right now.');
  }

  const embed = new EmbedBuilder()
    .setColor(price.free ? 0x57f287 : 0x1b2838)
    .setTitle(`💸 Price drop: ${watch.name}`)
    .setURL(STORE_APP_URL(watch.appId))
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Steam wishlist • ${price.currency || 'region price'}` })
    .setTimestamp();

  const thumbnail = steamHeaderImageUrl(watch.appId);
  if (thumbnail) embed.setThumbnail(thumbnail);

  return embed;
}

class SteamWishlistManager {
  /**
   * @param {{ dataFile?: string, fetcher?: (appId: string) => Promise<any>, notifier?: ((payload: any) => Promise<any>) | null, logger?: any, now?: () => number, maxWatches?: number }} [options]
   */
  constructor(options = {}) {
    this.dataFile = options.dataFile || DATA_FILE;
    this.fetcher = options.fetcher || ((appId) => fetchAppPrice(appId));
    this.notifier = options.notifier || null;
    this.logger = options.logger || console;
    this.now = options.now || (() => Date.now());
    this.maxWatches = options.maxWatches || getMaxWatchesPerUser();

    this.client = null;
    this.interval = null;
    this.initialTimer = null;
    this.data = { version: 1, users: {} };
    this.health = new Map();
    this.priceCache = new Map();
    this.pollInFlight = false;
  }

  async init(client) {
    this.client = client;
    await this.load();
    this.startPolling();
    return this;
  }

  async load() {
    try {
      await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
      const raw = await fs.readFile(this.dataFile, 'utf8');
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        this.data = parsed;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.error('Error loading Steam wishlist data:', error);
      }
    }

    this.normalize();
  }

  normalize() {
    if (!this.data || typeof this.data !== 'object') {
      this.data = { version: 1, users: {} };
    }
    if (!this.data.users || typeof this.data.users !== 'object') {
      this.data.users = {};
    }

    this.data.version = 1;

    for (const [userId, user] of Object.entries(this.data.users)) {
      if (!user || typeof user !== 'object') {
        delete this.data.users[userId];
        continue;
      }

      const watches = Array.isArray(user.watches) ? user.watches : [];
      user.watches = watches.map(normalizeWatch).filter(Boolean).slice(0, this.maxWatches);
    }
  }

  async save() {
    await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
    await fs.writeFile(this.dataFile, JSON.stringify(this.data, null, 2));
  }

  /**
   * @param {string} userId
   * @param {{ create?: boolean }} [options]
   */
  getUser(userId, { create = false } = {}) {
    let user = this.data.users[userId];

    if (!user || typeof user !== 'object') {
      if (!create) return null;
      user = { watches: [] };
      this.data.users[userId] = user;
    }

    if (!Array.isArray(user.watches)) user.watches = [];
    return user;
  }

  getWatches(userId) {
    const user = this.getUser(userId);
    return user ? user.watches : [];
  }

  getWatchCount(userId) {
    return this.getWatches(userId).length;
  }

  totalWatches() {
    return Object.values(this.data.users).reduce(
      (total, user) => total + (Array.isArray(user?.watches) ? user.watches.length : 0),
      0
    );
  }

  /**
   * @param {{ userId: string, appId: string, targetPrice?: number | null, guildId?: string | null, channelId?: string | null }} input
   */
  async addWatch({ userId, appId, targetPrice = null, guildId = null, channelId = null }) {
    const normalized = normalizeAppId(appId);
    if (!normalized) return { error: 'invalid_app' };

    const user = this.getUser(userId, { create: true });
    const normalizedTarget =
      Number.isFinite(targetPrice) && targetPrice > 0 ? Math.round(targetPrice * 100) / 100 : null;
    const existing = user.watches.find((watch) => watch.appId === normalized);

    if (existing) {
      if (normalizedTarget !== null) existing.targetPrice = normalizedTarget;
      if (guildId) existing.guildId = String(guildId);
      if (channelId) existing.channelId = String(channelId);
      await this.save();
      return { watch: existing, updated: true, fetched: existing.lastPrice !== null };
    }

    if (user.watches.length >= this.maxWatches) {
      return { error: 'limit', limit: this.maxWatches };
    }

    let info = null;
    try {
      info = await this.getPrice(normalized, { force: true });
    } catch {
      // A failed lookup still adds the watch; the next poll fills the baseline.
    }

    const nowIso = new Date(this.now()).toISOString();
    const watch = normalizeWatch({
      appId: normalized,
      name: info?.name || `App ${normalized}`,
      targetPrice: normalizedTarget,
      currency: info?.price?.currency || null,
      lastPrice: info?.price ? info.price.final : null,
      lastDiscount: info?.price?.discountPercent || 0,
      lastCheckedAt: info?.price ? nowIso : null,
      addedAt: nowIso,
      guildId,
      channelId,
    });

    const alreadyBelowTarget = Boolean(
      info?.price && normalizedTarget !== null && info.price.final <= normalizedTarget
    );

    if (alreadyBelowTarget) {
      // The add reply says "already at/below target"; don't fire a drop DM on
      // the first poll for a price that predates the watch.
      watch.lastNotifiedPrice = info.price.final;
      watch.lastNotifiedAt = nowIso;
    }

    user.watches.push(watch);
    await this.save();

    return {
      watch,
      updated: false,
      fetched: Boolean(info?.price),
      alreadyBelowTarget,
    };
  }

  /**
   * @param {string} userId
   * @param {string} key app id or 1-based list index
   */
  async removeWatch(userId, key) {
    const user = this.getUser(userId);
    if (!user) return null;

    let index = -1;
    const appId = normalizeAppId(key);

    if (appId) {
      index = user.watches.findIndex((watch) => watch.appId === appId);
    }

    if (index < 0 && /^\d{1,3}$/.test(String(key).trim())) {
      index = Number(String(key).trim()) - 1;
    }

    if (index < 0 || index >= user.watches.length) return null;

    const [removed] = user.watches.splice(index, 1);
    if (user.watches.length === 0) delete this.data.users[userId];
    await this.save();
    return removed;
  }

  /**
   * @param {string} appId
   * @param {{ force?: boolean }} [options]
   */
  async getPrice(appId, { force = false } = {}) {
    const cached = this.priceCache.get(appId);
    if (!force && cached && this.now() - cached.at < PRICE_CACHE_TTL_MS) {
      return cached.info;
    }

    const info = await this.fetcher(appId);
    this.priceCache.set(appId, { at: this.now(), info });
    return info;
  }

  isCoolingDown(appId) {
    const state = this.health.get(appId);
    return Boolean(state && state.nextAttemptAt > this.now());
  }

  markFailure(appId, error) {
    const now = this.now();
    const state = this.health.get(appId) || {
      fails: 0,
      nextAttemptAt: 0,
      lastError: null,
      lastLoggedAt: 0,
    };

    state.fails += 1;
    state.lastError = error?.message || String(error);
    state.nextAttemptAt =
      now + BACKOFF_STEPS_MS[Math.min(state.fails - 1, BACKOFF_STEPS_MS.length - 1)];

    if (!state.lastLoggedAt || now - state.lastLoggedAt >= HEALTH_REMINDER_MS) {
      state.lastLoggedAt = now;
      this.logger.warn(`Steam wishlist: app ${appId} failed (${state.fails}): ${state.lastError}`);
    }

    this.health.set(appId, state);
  }

  markHealthy(appId) {
    const state = this.health.get(appId);
    if (state && state.fails > 0) {
      this.logger.log(`Steam wishlist: app ${appId} recovered after ${state.fails} failure(s).`);
    }
    this.health.delete(appId);
  }

  /**
   * Updates a watch from a fetched price. Returns the change payload only when
   * the user should be notified; `notify: false` still records the price as
   * seen (used by a manual `!watch check`).
   * @param {any} watch
   * @param {any} info
   * @param {{ notify?: boolean }} [options]
   */
  applyPrice(watch, info, { notify = true } = {}) {
    const nowIso = new Date(this.now()).toISOString();
    watch.lastCheckedAt = nowIso;

    if (info?.name) watch.name = String(info.name).slice(0, 200);

    const price = info?.price;
    if (!price) return null;

    const previousPrice =
      Number.isFinite(watch.lastPrice) && watch.lastPrice >= 0 ? watch.lastPrice : null;
    const currencyChanged = Boolean(
      watch.currency && price.currency && watch.currency !== price.currency
    );

    const shouldNotify =
      previousPrice !== null &&
      !currencyChanged &&
      shouldNotifyPriceChange({
        previousPrice,
        currentPrice: price.final,
        targetPrice: watch.targetPrice,
        lastNotifiedPrice: watch.lastNotifiedPrice,
      });

    watch.currency = price.currency || watch.currency;
    watch.lastPrice = price.final;
    watch.lastDiscount = price.discountPercent || 0;

    if (previousPrice === null) {
      if (Number.isFinite(watch.targetPrice) && price.final <= watch.targetPrice) {
        watch.lastNotifiedPrice = price.final;
        watch.lastNotifiedAt = nowIso;
      }
      return null;
    }

    if (currencyChanged) {
      watch.lastNotifiedPrice = null;
      return null;
    }

    if (!shouldNotify) return null;

    watch.lastNotifiedPrice = price.final;
    watch.lastNotifiedAt = nowIso;

    return notify ? { previousPrice, price } : null;
  }

  async sendNotification(userId, watch, change) {
    const embed = buildPriceEmbed(watch, change);
    const payload = { userId, watch, ...change, embed };

    if (this.notifier) {
      return this.notifier(payload);
    }

    if (!this.client) return false;

    try {
      const user = await this.client.users.fetch(userId);
      await user.send({ embeds: [embed] });
      return true;
    } catch (error) {
      if (watch.channelId) {
        try {
          const channel = await this.client.channels.fetch(watch.channelId);
          await channel.send({ content: `<@${userId}>`, embeds: [embed] });
          return true;
        } catch (channelError) {
          this.logger.warn(
            `Steam wishlist: could not alert ${userId} for app ${watch.appId}: ${error.message}; channel fallback failed: ${channelError.message}`
          );
          return false;
        }
      }

      this.logger.warn(
        `Steam wishlist: could not DM ${userId} for app ${watch.appId}: ${error.message}`
      );
      return false;
    }
  }

  async poll() {
    if (this.pollInFlight) return { checked: 0, notified: 0, failed: 0 };

    this.pollInFlight = true;
    const result = { checked: 0, notified: 0, failed: 0 };

    try {
      /** @type {Map<string, Array<{ userId: string, watch: any }>>} */
      const targets = new Map();

      for (const [userId, user] of Object.entries(this.data.users)) {
        for (const watch of Array.isArray(user?.watches) ? user.watches : []) {
          if (!targets.has(watch.appId)) targets.set(watch.appId, []);
          targets.get(watch.appId).push({ userId, watch });
        }
      }

      let changed = false;
      let checkedApps = 0;

      for (const [appId, entries] of targets) {
        if (this.isCoolingDown(appId)) continue;

        let info;
        try {
          info = await this.getPrice(appId, { force: true });
          this.markHealthy(appId);
          result.checked += 1;
        } catch (error) {
          this.markFailure(appId, error);
          result.failed += 1;
          continue;
        }

        for (const { userId, watch } of entries) {
          const before = {
            lastPrice: watch.lastPrice,
            lastNotifiedPrice: watch.lastNotifiedPrice,
            lastNotifiedAt: watch.lastNotifiedAt,
            lastDiscount: watch.lastDiscount,
            currency: watch.currency,
          };

          const change = this.applyPrice(watch, info);
          changed = true;

          if (!change) continue;

          const delivered = await this.sendNotification(userId, watch, change).catch(() => false);

          if (delivered) {
            result.notified += 1;
          } else {
            // A closed DM or a deleted fallback channel must not consume the
            // alert: restore the baseline so the next poll retries it.
            watch.lastPrice = before.lastPrice;
            watch.lastNotifiedPrice = before.lastNotifiedPrice;
            watch.lastNotifiedAt = before.lastNotifiedAt;
            watch.lastDiscount = before.lastDiscount;
            watch.currency = before.currency;
          }
        }

        checkedApps += 1;
        if (checkedApps < targets.size) await sleep(REQUEST_SPACING_MS);
      }

      if (changed) await this.save();
    } finally {
      this.pollInFlight = false;
    }

    if (result.notified > 0) {
      this.logger.log(
        `Steam wishlist: checked ${result.checked} app(s), sent ${result.notified} alert(s).`
      );
    }

    return result;
  }

  /**
   * Force-refreshes one user's watches without sending alerts (the command
   * prints the new prices).
   * @param {string} userId
   */
  async refreshUser(userId) {
    const user = this.getUser(userId);
    if (!user) return [];

    const results = [];

    for (const watch of user.watches) {
      const previousPrice = Number.isFinite(watch.lastPrice) ? watch.lastPrice : null;

      try {
        const info = await this.getPrice(watch.appId, { force: true });
        this.applyPrice(watch, info, { notify: false });
        this.markHealthy(watch.appId);
        results.push({
          watch,
          previousPrice,
          price: info?.price || null,
          error: null,
        });
      } catch (error) {
        this.markFailure(watch.appId, error);
        results.push({ watch, previousPrice, price: null, error });
      }

      if (user.watches.indexOf(watch) < user.watches.length - 1) {
        await sleep(REQUEST_SPACING_MS);
      }
    }

    await this.save();
    return results;
  }

  getStatus() {
    return {
      users: Object.keys(this.data.users).length,
      watches: this.totalWatches(),
      maxPerUser: this.maxWatches,
      intervalMinutes: Math.round(getPollIntervalMs() / 60000),
    };
  }

  startPolling() {
    this.stop();

    this.interval = setInterval(
      () =>
        this.poll().catch((error) => {
          this.logger.error('Steam wishlist polling failed:', error.message);
        }),
      getPollIntervalMs()
    );

    this.initialTimer = setTimeout(() => {
      this.poll().catch((error) => {
        this.logger.error('Initial Steam wishlist poll failed:', error.message);
      });
    }, INITIAL_POLL_DELAY_MS);

    if (this.interval.unref) this.interval.unref();
    if (this.initialTimer.unref) this.initialTimer.unref();
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.interval = null;
    this.initialTimer = null;
  }
}

const steamWishlistManager = new SteamWishlistManager();

module.exports = steamWishlistManager;
module.exports.SteamWishlistManager = SteamWishlistManager;
module.exports.DATA_FILE = DATA_FILE;
module.exports.APPDETAILS_URL = APPDETAILS_URL;
module.exports.STORESEARCH_URL = STORESEARCH_URL;
module.exports.buildPriceEmbed = buildPriceEmbed;
module.exports.fetchAppPrice = fetchAppPrice;
module.exports.formatPrice = formatPrice;
module.exports.getMaxWatchesPerUser = getMaxWatchesPerUser;
module.exports.getPollIntervalMs = getPollIntervalMs;
module.exports.normalizeAppId = normalizeAppId;
module.exports.normalizeWatch = normalizeWatch;
module.exports.parsePriceOverview = parsePriceOverview;
module.exports.parseTargetPrice = parseTargetPrice;
module.exports.searchApps = searchApps;
module.exports.shouldNotifyPriceChange = shouldNotifyPriceChange;

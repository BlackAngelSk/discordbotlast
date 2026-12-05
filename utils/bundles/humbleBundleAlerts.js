/**
 * Automatic Humble Bundle alerts: posts new bundles to a configured channel and
 * announces the ones that ended.
 *
 * Config lives in data/humbleBundleAlerts.json:
 *   guilds[guildId] = {
 *     channelId, types: ['games'], enabled,
 *     seen: { [slug]: { title, url, endDate, type } },
 *     lastCheckedAt, lastPostedAt
 *   }
 */
'use strict';

const fs = require('fs').promises;
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { fetchChannelSafe } = require('../core/discordFetch');
const {
  getHumbleBundles,
  buildBundleEmbed: renderBundleEmbed,
  buildDigestPayloads,
  BUNDLE_TYPES,
} = require('./humbleBundle');

const DATA_FILE = path.join(__dirname, '..', '..', 'data', 'humbleBundleAlerts.json');
const POLL_INTERVAL = 30 * 60 * 1000;
const INITIAL_DELAY_MS = 45 * 1000;
const MAX_NEW_PER_POLL = 6;
const MAX_SEEN_ENTRIES = 500;
const DEFAULT_DAILY_HOUR = 9;

const TYPE_LABELS = {
  games: 'Games',
  books: 'Books & Comics',
  software: 'Software',
};

function sanitizeTypes(types) {
  if (types === 'all') return [...BUNDLE_TYPES];

  const list = (Array.isArray(types) ? types : [types])
    .map((type) => String(type || '').toLowerCase())
    .filter((type) => BUNDLE_TYPES.includes(type));

  return list.length > 0 ? [...new Set(list)] : ['games'];
}

function clampDailyHour(value) {
  const hour = Number(value);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DAILY_HOUR;
}

/** Local date key, e.g. 2026-12-05 — the digest runs once per local day. */
function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * A daily digest is due when it is explicitly enabled, the channel exists, the
 * configured local hour has passed, and today's digest has not been posted yet.
 *
 * @param {object|null} config
 * @param {Date} [now]
 */
function shouldPostDailyDigest(config, now = new Date()) {
  if (!config || config.dailyEnabled !== true || !config.channelId) return false;
  if (now.getHours() < clampDailyHour(config.dailyHour)) return false;
  return config.lastDigestDate !== localDateKey(now);
}

class HumbleBundleAlertsManager {
  constructor() {
    this.client = null;
    this.data = { guilds: {} };
    this.interval = null;
    this.initialTimer = null;
    this.pollInFlight = false;
    // Injectable so tests can feed fixtures without touching the network.
    this.fetcher = getHumbleBundles;
    this.dataFile = DATA_FILE;
  }

  async init(client) {
    this.client = client;

    try {
      await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
      this.data = JSON.parse(await fs.readFile(this.dataFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        await this.save();
      } else {
        console.error('Error loading Humble Bundle alert config:', error.message || error);
      }
    }

    if (!this.data || typeof this.data !== 'object') this.data = { guilds: {} };
    if (!this.data.guilds) this.data.guilds = {};

    this.startPolling();
  }

  async save() {
    await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
    await fs.writeFile(this.dataFile, JSON.stringify(this.data, null, 2));
  }

  getGuildConfig(guildId) {
    return this.data.guilds[guildId] || null;
  }

  /**
   * Point alerts at a channel. Existing bundles are seeded as "already seen" so
   * enabling the feature doesn't dump every live bundle into the channel.
   *
   * `dailyEnabled` defaults to true when the option is omitted; callers that
   * only change the channel can pass the existing value to preserve it.
   */
  async enable(guildId, channelId, { types, dailyEnabled, dailyHour } = {}) {
    const existing = this.data.guilds[guildId] || {};
    const normalizedTypes = sanitizeTypes(types !== undefined ? types : existing.types);
    const nextDailyEnabled =
      dailyEnabled !== undefined ? Boolean(dailyEnabled) : existing.dailyEnabled !== false;
    const nextDailyHour =
      dailyHour !== undefined ? clampDailyHour(dailyHour) : clampDailyHour(existing.dailyHour);

    let snapshot = null;
    try {
      snapshot = await this.fetcher({ types: normalizedTypes });
    } catch (error) {
      console.error('[humblebundle] could not seed alerts:', error.message || error);
    }

    const seen = { ...(existing.seen || {}) };
    if (snapshot) {
      for (const bundle of snapshot.bundles) {
        if (!seen[bundle.slug]) seen[bundle.slug] = this.toSeenEntry(bundle);
      }
    }

    this.data.guilds[guildId] = {
      channelId,
      types: normalizedTypes,
      enabled: true,
      seen,
      dailyEnabled: nextDailyEnabled,
      dailyHour: nextDailyHour,
      lastDigestDate: existing.channelId === channelId ? existing.lastDigestDate || null : null,
      lastDigestAt: existing.channelId === channelId ? existing.lastDigestAt || null : null,
      digestMessageIds:
        existing.channelId === channelId && Array.isArray(existing.digestMessageIds)
          ? existing.digestMessageIds
          : [],
      lastCheckedAt: snapshot ? snapshot.fetchedAt : new Date().toISOString(),
      lastPostedAt: existing.lastPostedAt || null,
    };

    await this.save();

    return {
      config: this.data.guilds[guildId],
      seeded: snapshot ? snapshot.bundles.length : 0,
    };
  }

  /**
   * Patch an existing guild config. Used by the /setup category; throws a
   * readable error instead of creating a half-configured channel-less entry.
   */
  async updateConfig(guildId, patch = {}) {
    const existing = this.data.guilds[guildId];
    if (!existing) throw new Error('Pick the Humble Bundle channel first');

    const next = { ...existing, ...patch };
    if (patch.types !== undefined) next.types = sanitizeTypes(patch.types);
    if (patch.dailyEnabled !== undefined) next.dailyEnabled = Boolean(patch.dailyEnabled);
    if (patch.dailyHour !== undefined) next.dailyHour = clampDailyHour(patch.dailyHour);
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.channelId && patch.channelId !== existing.channelId) {
      next.channelId = String(patch.channelId);
      next.digestMessageIds = [];
    }

    this.data.guilds[guildId] = next;
    await this.save();
    return next;
  }

  async disable(guildId) {
    const config = this.data.guilds[guildId];
    if (!config) return false;

    config.enabled = false;
    await this.save();
    return true;
  }

  async remove(guildId) {
    if (!this.data.guilds[guildId]) return false;
    delete this.data.guilds[guildId];
    await this.save();
    return true;
  }

  toSeenEntry(bundle) {
    return {
      title: bundle.title,
      url: bundle.url,
      type: bundle.type,
      endDate: bundle.endDate ? bundle.endDate.toISOString() : null,
    };
  }

  startPolling() {
    if (this.interval) clearInterval(this.interval);

    this.interval = setInterval(() => {
      this.poll().catch((error) => {
        console.error('[humblebundle] alert poll failed:', error.message || error);
      });
    }, POLL_INTERVAL);
    this.interval.unref?.();

    this.initialTimer = setTimeout(() => {
      this.poll().catch((error) => {
        console.error('[humblebundle] initial alert poll failed:', error.message || error);
      });
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref?.();
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.interval = null;
    this.initialTimer = null;
  }

  async poll() {
    if (this.pollInFlight || !this.client) return;
    this.pollInFlight = true;

    try {
      for (const [guildId, config] of Object.entries(this.data.guilds)) {
        if (!config?.channelId || config.enabled === false) continue;

        const dailyDue = shouldPostDailyDigest(config);
        let result;
        try {
          // The daily digest should show today's prices, so it forces a fetch;
          // normal alert polls use the 30-minute cache.
          result = await this.fetcher({
            types: sanitizeTypes(config.types),
            force: dailyDue,
          });
        } catch (error) {
          console.warn(`[humblebundle] guild ${guildId}: fetch failed — ${error.message || error}`);
          continue;
        }

        // Snapshot the state BEFORE diff() mutates it: the new state is only
        // committed once the messages actually reached the channel — otherwise a
        // deleted channel or a missing Send Messages permission silently eats the
        // alert forever (the bundle is "seen" but was never posted).
        const seenBefore = JSON.parse(JSON.stringify(config.seen || {}));
        const { fresh, ended } = this.diff(config, result.bundles);
        const nextSeen = config.seen;

        config.lastCheckedAt = new Date().toISOString();
        config.seen = seenBefore;
        await this.save();

        if (fresh.length === 0 && ended.length === 0 && !dailyDue) continue;

        const channel = await fetchChannelSafe(this.client, config.channelId);
        if (!channel || !channel.isTextBased()) {
          console.warn(
            `[humblebundle] guild ${guildId}: channel ${config.channelId} is not a usable text channel`
          );
          continue;
        }

        if (fresh.length > 0 || ended.length > 0) {
          const posted = new Set();
          const removed = new Set();
          try {
            // One message per bundle: the id is stored so the message can be
            // removed from the channel when that bundle ends.
            for (const bundle of fresh.slice(0, MAX_NEW_PER_POLL)) {
              const message = await channel.send(this.buildBundleEmbed(bundle));
              posted.add(bundle.slug);
              const entry = nextSeen[bundle.slug];
              if (entry && message?.id) entry.messageId = message.id;
            }

            if (fresh.length > MAX_NEW_PER_POLL) {
              await channel.send(
                `🎁 ${fresh.length - MAX_NEW_PER_POLL} more new bundles are live — <https://www.humblebundle.com/bundles>`
              );
            }

            const undeletable = [];
            for (const entry of ended) {
              const deleted = await this.deleteAnnouncement(channel, entry);
              if (deleted) removed.add(entry.slug);
              else undeletable.push(entry);
            }

            if (undeletable.length > 0) await channel.send(this.buildEndedPayload(undeletable));

            config.seen = nextSeen;
            config.lastPostedAt = new Date().toISOString();
            await this.save();
          } catch (error) {
            // Keep only what reached the channel: posted bundles stay seen, the rest
            // (and any ended bundle whose message is still there) is retried later.
            const committed = { ...seenBefore };
            for (const slug of posted) {
              if (nextSeen[slug]) committed[slug] = nextSeen[slug];
            }
            for (const slug of removed) delete committed[slug];
            config.seen = committed;
            await this.save();
            console.error(
              `[humblebundle] guild ${guildId}: could not post alerts — ${error.message || error}`
            );
          }
        }

        if (dailyDue) {
          try {
            await this.postDailyDigest(guildId, config, result);
          } catch (error) {
            console.error(
              `[humblebundle] guild ${guildId}: could not update the daily digest — ${error.message || error}`
            );
          }
        }
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * Create or edit the daily digest in place. Editing (rather than posting a
   * new copy every day) keeps one current message set in the channel and does
   * not require Manage Messages for the common path.
   */
  async postDailyDigest(guildId, config, result) {
    if (!config?.channelId) throw new Error('no Humble Bundle channel configured');

    const channel = await fetchChannelSafe(this.client, config.channelId);
    if (!channel || !channel.isTextBased()) {
      throw new Error('channel is not a usable text channel');
    }

    const bundles = Array.isArray(result?.bundles) ? result.bundles : [];
    const payloads = buildDigestPayloads(bundles, {
      types: sanitizeTypes(config.types),
      fetchedAt: result?.fetchedAt || new Date().toISOString(),
      title: 'Daily Humble Bundle update',
      note: 'prices included',
      compact: true,
    });

    const previous = Array.isArray(config.digestMessageIds) ? [...config.digestMessageIds] : [];
    const ids = [];

    for (let index = 0; index < payloads.length; index += 1) {
      const payload = payloads[index];
      let message = null;

      if (previous[index]) {
        try {
          message = await channel.messages.fetch(previous[index]);
          await message.edit(payload);
        } catch {
          message = null;
        }
      }

      if (!message) message = await channel.send(payload);
      if (message?.id) ids.push(message.id);
    }

    // Remove stale digest messages when the bundle list shrinks.
    for (const id of previous.slice(payloads.length)) {
      try {
        const message = await channel.messages.fetch(id);
        await message.delete();
      } catch {
        // The message may already be gone or not deletable; not fatal.
      }
    }

    config.digestMessageIds = ids;
    config.lastDigestDate = localDateKey();
    config.lastDigestAt = new Date().toISOString();
    await this.save();

    return { messages: ids.length, bundles: bundles.length };
  }

  /** Force the daily digest now (setup action / manual command). */
  async postDigestNow(guildId) {
    const config = this.data.guilds[guildId];
    if (!config?.channelId) throw new Error('Pick the Humble Bundle channel first');

    const result = await this.fetcher({
      types: sanitizeTypes(config.types),
      force: true,
    });
    return this.postDailyDigest(guildId, config, result);
  }

  /**
   * Split the live list into bundles we have not announced yet and tracked
   * bundles whose end date has passed. Mutates config.seen.
   */
  diff(config, bundles) {
    const now = Date.now();
    const seen = config.seen && typeof config.seen === 'object' ? config.seen : {};
    const fresh = [];
    const ended = [];

    for (const bundle of bundles) {
      if (bundle.ended) continue;

      const known = seen[bundle.slug];
      if (!known) {
        fresh.push(bundle);
        seen[bundle.slug] = this.toSeenEntry(bundle);
        continue;
      }

      // Humble sometimes extends a sale; keep the tracked end date current.
      const endDate = bundle.endDate ? bundle.endDate.toISOString() : null;
      if (endDate && endDate !== known.endDate) {
        known.endDate = endDate;
        known.title = bundle.title;
      }
    }

    for (const [slug, entry] of Object.entries(seen)) {
      const end = entry?.endDate ? new Date(entry.endDate).getTime() : null;
      if (end && end <= now) {
        ended.push({ slug, ...entry });
        delete seen[slug];
      }
    }

    // Keep the file bounded: oldest entries go first once the cap is hit.
    const entries = Object.entries(seen);
    if (entries.length > MAX_SEEN_ENTRIES) {
      for (const [slug] of entries.slice(0, entries.length - MAX_SEEN_ENTRIES)) {
        delete seen[slug];
      }
    }

    config.seen = seen;
    return { fresh, ended };
  }

  /** One embed for one newly-live bundle. */
  buildBundleEmbed(bundle) {
    const typeLabel = (TYPE_LABELS[bundle.type] || 'Games').toLowerCase();

    return {
      embeds: [
        renderBundleEmbed(bundle, {
          titleOverride: `🎁 New ${typeLabel} bundle: ${bundle.title}`,
        }),
      ],
    };
  }

  /** Remove the announcement message we posted for a bundle that has ended. */
  async deleteAnnouncement(channel, entry) {
    if (!entry?.messageId) return false;

    try {
      const message = await channel.messages.fetch(entry.messageId);
      await message.delete();
      return true;
    } catch {
      // Message already gone, or we lost Manage Messages — fall back to a notice.
      return false;
    }
  }

  buildEndedPayload(ended) {
    const lines = ended.slice(0, 10).map((entry) => {
      const label = entry.title || entry.slug;
      return entry.url ? `• [${label}](${entry.url})` : `• ${label}`;
    });

    const embed = new EmbedBuilder()
      .setColor(0x4e5058)
      .setTitle(ended.length === 1 ? '⌛ Bundle ended' : `⌛ ${ended.length} bundles ended`)
      .setDescription(
        `${lines.join('\n')}\n\nRemoved from the watch list — the announcement message could not be deleted.`
      )
      .setTimestamp();

    return { embeds: [embed] };
  }

  getStatus(guildId) {
    const config = this.getGuildConfig(guildId);
    if (!config) return null;

    const seen = Object.keys(config.seen || {});
    const nextEnd = Object.values(config.seen || {})
      .map((entry) => (entry.endDate ? new Date(entry.endDate).getTime() : null))
      .filter((time) => Number.isFinite(time) && time > Date.now())
      .sort((left, right) => left - right)[0];

    return {
      channelId: config.channelId,
      enabled: config.enabled !== false,
      types: sanitizeTypes(config.types),
      tracked: seen.length,
      dailyEnabled: config.dailyEnabled === true,
      dailyHour: clampDailyHour(config.dailyHour),
      lastDigestAt: config.lastDigestAt || null,
      digestMessages: Array.isArray(config.digestMessageIds) ? config.digestMessageIds.length : 0,
      lastCheckedAt: config.lastCheckedAt || null,
      lastPostedAt: config.lastPostedAt || null,
      nextEndAt: nextEnd ? new Date(nextEnd).toISOString() : null,
    };
  }
}

module.exports = new HumbleBundleAlertsManager();
module.exports.HumbleBundleAlertsManager = HumbleBundleAlertsManager;
module.exports.sanitizeTypes = sanitizeTypes;
module.exports.shouldPostDailyDigest = shouldPostDailyDigest;
module.exports.clampDailyHour = clampDailyHour;
module.exports.localDateKey = localDateKey;
module.exports.POLL_INTERVAL = POLL_INTERVAL;
module.exports.DEFAULT_DAILY_HOUR = DEFAULT_DAILY_HOUR;

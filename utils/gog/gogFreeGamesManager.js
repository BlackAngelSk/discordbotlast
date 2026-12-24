// @ts-check
/**
 * GOG giveaway alerts.
 *
 * Polls GOG's homepage for the running limited-time giveaway (free to keep) and
 * posts it once per guild channel. GOG runs at most one giveaway at a time, so
 * there is no digest to throttle — each drop is a single card.
 *
 * Delivery follows the same rule as the Epic/Steam free-game managers: a card is
 * marked announced only after `channel.send` resolved, so a missing permission or
 * a deleted channel is retried on the next poll instead of silently consuming the
 * giveaway.
 */

'use strict';

const fs = require('fs').promises;
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { fetchChannelSafe } = require('../core/discordFetch');
const settingsManager = require('../core/settingsManager');
const { fetchGiveaway, fetchFreeGames, buildGiveawayKey } = require('./gogFreeGames');

const DATA_FILE = path.join(__dirname, '..', '..', 'data', 'gogFreeGamesAlerts.json');
const POLL_INTERVAL = 30 * 60 * 1000;
const INITIAL_POLL_DELAY = 18000;
const ANNOUNCED_HISTORY_LIMIT = 40;
const GOG_COLOR = 0x8b46ff;

/** @param {string | null | undefined} value */
function toUnix(value) {
  if (!value) return null;
  const timestamp = Math.floor(new Date(value).getTime() / 1000);
  return Number.isFinite(timestamp) ? timestamp : null;
}

class GogFreeGamesManager {
  /**
   * @param {{ dataFile?: string, giveawayFetcher?: typeof fetchGiveaway, freeGamesFetcher?: typeof fetchFreeGames }} [options]
   */
  constructor({ dataFile, giveawayFetcher, freeGamesFetcher } = {}) {
    this.dataFile = dataFile || DATA_FILE;
    this.giveawayFetcher = giveawayFetcher || fetchGiveaway;
    this.freeGamesFetcher = freeGamesFetcher || fetchFreeGames;
    this.client = null;
    this.interval = null;
    this.data = { guilds: {} };
    this.pollInFlight = false;
  }

  async init(client) {
    this.client = client;

    try {
      await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
      const raw = await fs.readFile(this.dataFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = { guilds: {}, ...(parsed || {}) };
      if (!this.data.guilds || typeof this.data.guilds !== 'object') this.data.guilds = {};
    } catch (error) {
      if (/** @type {any} */ (error).code === 'ENOENT') {
        await this.save();
      } else {
        console.error('Error loading GOG free-game alerts config:', error);
      }
    }

    this.startPolling();
  }

  async save() {
    await fs.writeFile(this.dataFile, JSON.stringify(this.data, null, 2));
  }

  /** @param {string} guildId */
  getGuildConfig(guildId) {
    return this.data.guilds[guildId] || null;
  }

  /** @param {string} guildId */
  isFeatureEnabled(guildId) {
    const settings = settingsManager.get(guildId);
    return settings?.features?.gogFreeGamesAlerts !== false;
  }

  /**
   * Enables alerts for a guild. Whatever giveaway is running right now is seeded
   * as announced so pointing the bot at a channel does not dump a giveaway the
   * channel may already know about — `!gogfree test` posts it on demand.
   *
   * @param {string} guildId
   * @param {string} channelId
   */
  async enableAlerts(guildId, channelId) {
    const existing = this.getGuildConfig(guildId) || {};
    const giveaway = await this.giveawayFetcher().catch((error) => {
      console.error('GOG giveaway lookup failed while enabling alerts:', error.message);
      return null;
    });

    this.data.guilds[guildId] = {
      ...existing,
      channelId,
      announcedGiveaways: giveaway
        ? this.pruneAnnounced([...(existing.announcedGiveaways || []), buildGiveawayKey(giveaway)])
        : existing.announcedGiveaways || [],
      lastGiveaway: giveaway || existing.lastGiveaway || null,
      lastCheckedAt: new Date().toISOString(),
    };

    await this.save();
    return giveaway;
  }

  /** @param {string} guildId */
  async disableAlerts(guildId) {
    delete this.data.guilds[guildId];
    await this.save();
  }

  /** @param {string[]} keys */
  pruneAnnounced(keys) {
    const seen = new Set();
    const pruned = [];

    for (const key of keys) {
      if (!key || seen.has(key)) continue;
      seen.add(key);
      pruned.push(key);
    }

    return pruned.slice(-ANNOUNCED_HISTORY_LIMIT);
  }

  /**
   * @param {any} config
   * @param {any} giveaway
   */
  hasAnnounced(config, giveaway) {
    const announced = Array.isArray(config?.announcedGiveaways) ? config.announcedGiveaways : [];
    return announced.includes(buildGiveawayKey(giveaway));
  }

  async fetchSnapshot() {
    const giveaway = await this.giveawayFetcher();
    return { fetchedAt: new Date().toISOString(), giveaway };
  }

  /** Live lookup for the commands: the running giveaway, or null. */
  async checkGiveaway() {
    return this.giveawayFetcher();
  }

  /** Live lookup for the commands: permanently free / free-to-play titles. */
  async fetchFreeGamesList(options) {
    return this.freeGamesFetcher(options);
  }

  /**
   * @param {{ slug: string, title: string, url: string, imageUrl: string | null, endDate: string | null }} giveaway
   */
  buildGiveawayAlert(giveaway) {
    const endUnix = toUnix(giveaway.endDate);
    // The embed title already links to the store page — do not repeat the URL in the body.
    const lines = [
      '**Free to keep** — add it to your GOG library before the giveaway ends; it stays yours.',
      endUnix ? `⏳ Ends <t:${endUnix}:R> (<t:${endUnix}:f>)` : '⏳ No end date announced yet.',
    ];

    const embed = new EmbedBuilder()
      .setColor(GOG_COLOR)
      .setTitle(`🎁 GOG giveaway: ${giveaway.title}`)
      .setURL(giveaway.url)
      .setDescription(lines.join('\n\n'))
      .setFooter({ text: 'GOG free game giveaway' })
      .setTimestamp();

    if (giveaway.imageUrl) embed.setImage(giveaway.imageUrl);

    return { embeds: [embed] };
  }

  /**
   * @param {{ games: any[], total: number }} listing
   * @param {{ limit?: number }} [options]
   */
  buildFreeGamesEmbed(listing, { limit = 15 } = {}) {
    const games = (listing?.games || []).slice(0, limit);
    const embed = new EmbedBuilder()
      .setColor(GOG_COLOR)
      .setTitle('🆓 Free games on GOG')
      .setURL('https://www.gog.com/en/games?priceRange=0,0')
      .setFooter({ text: 'Permanently free / free-to-play — not a limited-time giveaway' })
      .setTimestamp();

    if (games.length === 0) {
      embed.setDescription('GOG returned no free games right now.');
      return embed;
    }

    embed.setDescription(games.map((game) => `• [${game.title}](${game.url})`).join('\n'));

    const remaining = (listing?.games?.length || 0) - games.length;
    if (remaining > 0) {
      embed.addFields({
        name: 'And more',
        value: `${remaining} further free titles in the catalogue — [browse them all](https://www.gog.com/en/games?priceRange=0,0)`,
      });
    }

    return embed;
  }

  startPolling() {
    if (this.interval) clearInterval(this.interval);
    this.interval = setInterval(
      () =>
        this.poll().catch((error) => {
          console.error('GOG free-game polling failed:', error.message);
        }),
      POLL_INTERVAL
    );
    // Never hold the process open for the poll timer.
    if (typeof this.interval.unref === 'function') this.interval.unref();

    setTimeout(() => {
      this.poll().catch((error) => {
        console.error('Initial GOG free-game poll failed:', error.message);
      });
    }, INITIAL_POLL_DELAY).unref();
  }

  async poll() {
    if (this.pollInFlight) return;
    this.pollInFlight = true;

    try {
      const snapshot = await this.fetchSnapshot();
      const giveaway = snapshot.giveaway;

      for (const [guildId, config] of Object.entries(this.data.guilds)) {
        if (!config?.channelId || !this.isFeatureEnabled(guildId)) continue;

        config.lastCheckedAt = snapshot.fetchedAt;
        if (!giveaway) continue;

        config.lastGiveaway = giveaway;
        if (this.hasAnnounced(config, giveaway)) continue;

        const channel = await fetchChannelSafe(this.client, config.channelId);
        if (!channel || !channel.isTextBased()) continue;

        const delivered = await this.deliverAlert(channel, giveaway, guildId);
        if (delivered) {
          config.announcedGiveaways = this.pruneAnnounced([
            ...(config.announcedGiveaways || []),
            buildGiveawayKey(giveaway),
          ]);
          config.lastAlertSentAt = new Date().toISOString();
        }
      }

      await this.save();
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * @param {any} channel
   * @param {any} giveaway
   * @param {string} guildId
   */
  async deliverAlert(channel, giveaway, guildId) {
    try {
      await channel.send(this.buildGiveawayAlert(giveaway));
    } catch (error) {
      console.error(
        `GOG giveaway alert failed to send in guild ${guildId} (${giveaway?.title}): ${error.message}`
      );
      return false;
    }

    console.log(`🎁 GOG giveaway alert sent in guild ${guildId}: ${giveaway?.title}`);
    return true;
  }
}

const manager = new GogFreeGamesManager();

module.exports = manager;
module.exports.GogFreeGamesManager = GogFreeGamesManager;
module.exports.buildGiveawayKey = buildGiveawayKey;
module.exports.DATA_FILE = DATA_FILE;

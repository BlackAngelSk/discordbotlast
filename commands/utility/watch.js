const { EmbedBuilder } = require('discord.js');
const settingsManager = require('../../utils/settingsManager');
const steamWishlistManager = require('../../utils/steamWishlistManager');
const {
  formatPrice,
  normalizeAppId,
  parseTargetPrice,
  searchApps,
} = require('../../utils/steam/steamWishlistManager');
const { steamHeaderImageUrl } = require('../../utils/steam/steamSaleDeals');

const CHECK_COOLDOWN_MS = 60 * 1000;
const SEARCH_COOLDOWN_MS = 10 * 1000;
const cooldowns = new Map();

function cooldownLeft(key, windowMs) {
  const last = cooldowns.get(key) || 0;
  const remaining = last + windowMs - Date.now();
  return remaining > 0 ? remaining : 0;
}

function markCooldown(key) {
  cooldowns.set(key, Date.now());
}

function formatChecked(iso) {
  if (!iso) return 'not checked yet';
  const timestamp = Math.floor(new Date(iso).getTime() / 1000);
  return Number.isFinite(timestamp) ? `<t:${timestamp}:R>` : 'not checked yet';
}

function storeUrl(appId) {
  return `https://store.steampowered.com/app/${appId}/`;
}

function buildUsageEmbed(prefix) {
  return new EmbedBuilder()
    .setColor(0x1b2838)
    .setTitle('👀 Steam wishlist price watcher')
    .setDescription(
      'Track a Steam game and get a DM when its price drops or hits your target.\n' +
        'Alerts are sent by DM, so keep DMs open (a channel fallback is used if possible).'
    )
    .addFields(
      {
        name: 'Commands',
        value:
          `\`${prefix}watch add <appid|store url> [target]\` — start watching\n` +
          `\`${prefix}watch list\` — your watches and current prices\n` +
          `\`${prefix}watch remove <appid|#>\` — stop watching\n` +
          `\`${prefix}watch check\` — refresh your prices now\n` +
          `\`${prefix}watch search <name>\` — find an app id`,
      },
      {
        name: 'Examples',
        value:
          `\`${prefix}watch add 1091500 19.99\`\n` +
          `\`${prefix}watch add https://store.steampowered.com/app/1091500/ 20\`\n` +
          `\`${prefix}watch 1091500\` — shorthand for add`,
      }
    )
    .setFooter({ text: 'Prices come from the Steam store in your region currency.' });
}

async function addWatch(message, args, prefix) {
  const appInput = args[0];
  if (!appInput) {
    return message.reply({
      embeds: [buildUsageEmbed(prefix)],
    });
  }

  const appId = normalizeAppId(appInput);
  if (!appId) {
    return message.reply(
      `❌ I need a Steam app id or store link — e.g. \`${prefix}watch add 1091500 19.99\`. ` +
        `Use \`${prefix}watch search <name>\` if you only know the game name.`
    );
  }

  const target = parseTargetPrice(args[1]);
  if (Number.isNaN(target)) {
    return message.reply(
      '❌ Target price must be a positive number like `19.99` (or `19,99`). Leave it out to alert on any drop.'
    );
  }

  const result = await steamWishlistManager.addWatch({
    userId: message.author.id,
    appId,
    targetPrice: target,
    guildId: message.guild?.id || null,
    channelId: message.channel?.id || null,
  });

  if (result.error === 'invalid_app') {
    return message.reply('❌ That does not look like a Steam app id or store link.');
  }

  if (result.error === 'limit') {
    return message.reply(
      `❌ You are at the ${result.limit}-watch limit. Remove one with \`${prefix}watch remove <appid>\` first.`
    );
  }

  const watch = result.watch;
  const lines = [];

  if (result.updated) {
    lines.push(
      target !== null
        ? `Target updated to **${formatPrice(target, watch.currency)}**.`
        : `You are already watching this game.`
    );
  } else {
    lines.push(
      watch.lastPrice !== null
        ? `Now: **${formatPrice(watch.lastPrice, watch.currency)}**`
        : 'Steam did not return a price right now — I will retry on the next cycle.'
    );
    lines.push(
      Number.isFinite(watch.targetPrice)
        ? `Target: **${formatPrice(watch.targetPrice, watch.currency)}**`
        : 'Alert: **any price drop**'
    );
  }

  if (result.alreadyBelowTarget) {
    lines.push('It is already at or below your target.');
  } else if (!result.updated) {
    lines.push('I will DM you when it drops.');
  }

  const count = steamWishlistManager.getWatchCount(message.author.id);
  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setTitle(`👀 Watching ${watch.name}`)
    .setURL(storeUrl(watch.appId))
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `Steam app ${watch.appId} • ${count}/${steamWishlistManager.maxWatches} slots`,
    });

  const thumbnail = steamHeaderImageUrl(watch.appId);
  if (thumbnail) embed.setThumbnail(thumbnail);

  return message.reply({ embeds: [embed] });
}

async function removeWatch(message, args, prefix) {
  const key = args[0];
  if (!key) {
    return message.reply(
      `❌ Use \`${prefix}watch remove <appid|#>\` — see \`${prefix}watch list\`.`
    );
  }

  const removed = await steamWishlistManager.removeWatch(message.author.id, key);
  if (!removed) {
    return message.reply(`❌ You are not watching that. See \`${prefix}watch list\`.`);
  }

  return message.reply(`✅ Stopped watching **${removed.name}** (\`${removed.appId}\`).`);
}

async function listWatches(message, prefix) {
  const watches = steamWishlistManager.getWatches(message.author.id);

  if (watches.length === 0) {
    return message.reply({
      embeds: [buildUsageEmbed(prefix)],
    });
  }

  const description = watches
    .map((watch, index) => {
      const price =
        watch.lastPrice === null ? 'price pending' : formatPrice(watch.lastPrice, watch.currency);
      const target = Number.isFinite(watch.targetPrice)
        ? ` · target ${formatPrice(watch.targetPrice, watch.currency)}`
        : '';
      const checked = watch.lastCheckedAt ? ` · checked ${formatChecked(watch.lastCheckedAt)}` : '';

      return (
        `**${index + 1}. ${watch.name}**\n` + `\`${watch.appId}\` — ${price}${target}${checked}`
      );
    })
    .join('\n\n');

  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setTitle(`👀 ${message.member?.displayName || message.author.username}'s Steam wishlist`)
    .setDescription(description.slice(0, 4000))
    .setFooter({
      text: `${watches.length}/${steamWishlistManager.maxWatches} slots • \`${prefix}watch remove <appid>\``,
    });

  return message.reply({ embeds: [embed] });
}

async function checkWatches(message, prefix) {
  const watches = steamWishlistManager.getWatches(message.author.id);
  if (watches.length === 0) {
    return message.reply(
      `❌ You have no watches yet. Add one with \`${prefix}watch add <appid>\`.`
    );
  }

  const key = `check:${message.author.id}`;
  const remaining = cooldownLeft(key, CHECK_COOLDOWN_MS);
  if (remaining > 0) {
    return message.reply(`⏳ You checked recently — try again in ${Math.ceil(remaining / 1000)}s.`);
  }
  markCooldown(key);

  const status = await message.reply(`🔄 Checking ${watches.length} watch(es)…`);
  const results = await steamWishlistManager.refreshUser(message.author.id);

  const lines = results.map(({ watch, previousPrice, price, error }) => {
    if (error) {
      return `⚠️ **${watch.name}** — check failed (${String(error.message).slice(0, 80)})`;
    }
    if (!price) {
      return `• **${watch.name}** — no price available`;
    }

    const now = formatPrice(price.final, price.currency);
    if (previousPrice !== null && previousPrice !== price.final) {
      return `• **${watch.name}** — ${formatPrice(previousPrice, price.currency)} → **${now}**`;
    }

    return `• **${watch.name}** — **${now}**`;
  });

  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setTitle('🔄 Wishlist prices refreshed')
    .setDescription(lines.join('\n').slice(0, 4000))
    .setTimestamp();

  return status.edit({ content: null, embeds: [embed] });
}

async function search(message, args, prefix) {
  const term = args.join(' ').trim();
  if (!term) {
    return message.reply(`❌ Use \`${prefix}watch search <game name>\`.`);
  }

  const key = `search:${message.author.id}`;
  const remaining = cooldownLeft(key, SEARCH_COOLDOWN_MS);
  if (remaining > 0) {
    return message.reply(
      `⏳ Search is on cooldown — try again in ${Math.ceil(remaining / 1000)}s.`
    );
  }
  markCooldown(key);

  if (message.channel?.sendTyping) {
    await message.channel.sendTyping().catch(() => {});
  }

  let results;
  try {
    results = await searchApps(term);
  } catch (error) {
    return message.reply(
      `❌ Steam search failed (${String(error.message).slice(0, 100)}). ` +
        `Paste the store link instead: \`${prefix}watch add <url>\`.`
    );
  }

  if (results.length === 0) {
    return message.reply(`🔍 No Steam results for **${term}**.`);
  }

  const description = results
    .map(
      (item) =>
        `**${item.name}**\n\`${item.appId}\` — ${
          item.price ? formatPrice(item.price.final, item.price.currency) : 'no price listed'
        }`
    )
    .join('\n\n');

  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setTitle(`🔍 Steam results for “${term.slice(0, 100)}”`)
    .setDescription(description)
    .setFooter({ text: `Track one with ${prefix}watch add <appid> [target]` });

  return message.reply({ embeds: [embed] });
}

module.exports = {
  name: 'watch',
  description: 'Track Steam wishlist prices and get a DM when they drop.',
  usage:
    '!watch add <appid|store url> [target]\n' +
    '!watch list\n' +
    '!watch remove <appid|#>\n' +
    '!watch check\n' +
    '!watch search <name>',
  aliases: ['wishlist', 'pricewatch'],
  category: 'utility',
  async execute(message, args) {
    const prefix = message.guild ? settingsManager.get(message.guild.id).prefix : '!';
    const subcommand = (args[0] || 'list').toLowerCase();

    if (subcommand === 'add') return addWatch(message, args.slice(1), prefix);
    if (subcommand === 'remove' || subcommand === 'rm' || subcommand === 'delete') {
      return removeWatch(message, args.slice(1), prefix);
    }
    if (subcommand === 'list' || subcommand === 'status') return listWatches(message, prefix);
    if (subcommand === 'check' || subcommand === 'refresh') return checkWatches(message, prefix);
    if (subcommand === 'search' || subcommand === 'find')
      return search(message, args.slice(1), prefix);

    if (normalizeAppId(subcommand)) {
      return addWatch(message, args, prefix);
    }

    return message.reply({ embeds: [buildUsageEmbed(prefix)] });
  },
};

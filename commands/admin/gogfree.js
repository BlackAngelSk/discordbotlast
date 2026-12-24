const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const gogFreeGamesManager = require('../../utils/gogFreeGamesManager');

function unix(date) {
  if (!date) return null;
  const timestamp = Math.floor(new Date(date).getTime() / 1000);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function describeGiveaway(giveaway) {
  if (!giveaway) return 'No giveaway is running right now.';
  const endUnix = unix(giveaway.endDate);
  const ends = endUnix ? ` — ends <t:${endUnix}:R>` : '';
  return `[${giveaway.title}](${giveaway.url})${ends}`;
}

module.exports = {
  name: 'gogfree',
  description: 'Check GOG for free games and configure giveaway alerts.',
  usage:
    '!gogfree list\n!gogfree check\n!gogfree free [count]\n!gogfree set #channel\n!gogfree remove\n!gogfree test [#channel]',
  aliases: ['gog', 'gogalert', 'gogfreegames'],
  category: 'admin',
  async execute(message, args) {
    if (!message.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return message.reply('❌ You need **Manage Server** permission to use this command.');
    }

    const subcommand = args[0]?.toLowerCase() || 'list';
    const config = gogFreeGamesManager.getGuildConfig(message.guild.id);

    if (subcommand === 'list' || subcommand === 'status') {
      const embed = new EmbedBuilder()
        .setColor(0x8b46ff)
        .setTitle('🎁 GOG Free Games')
        .setTimestamp();

      if (!config?.channelId) {
        embed.setDescription(
          'No alert channel is configured. Use `!gogfree set #channel` to enable giveaway alerts.'
        );
      } else {
        embed.setDescription(`Giveaway alerts are enabled in <#${config.channelId}>.`).addFields(
          {
            name: 'What gets posted',
            value: '• Every limited-time GOG giveaway (free to keep), posted once',
          },
          {
            name: 'Last checked',
            value: config.lastCheckedAt
              ? `<t:${Math.floor(new Date(config.lastCheckedAt).getTime() / 1000)}:R>`
              : 'Not checked yet',
          },
          {
            name: 'Announced giveaways',
            value: `${(config.announcedGiveaways || []).length} tracked`,
            inline: true,
          }
        );
      }

      try {
        const giveaway = await gogFreeGamesManager.checkGiveaway();
        embed.addFields({ name: 'Live on GOG now', value: describeGiveaway(giveaway) });
      } catch (error) {
        embed.addFields({
          name: 'Live on GOG now',
          value: `⚠️ Lookup failed: ${error.message}`,
        });
      }

      return message.reply({ embeds: [embed] });
    }

    if (subcommand === 'check') {
      let giveaway;
      try {
        giveaway = await gogFreeGamesManager.checkGiveaway();
      } catch (error) {
        return message.reply(`❌ GOG giveaway lookup failed: ${error.message}`);
      }

      const embed = new EmbedBuilder()
        .setColor(0x8b46ff)
        .setTitle(giveaway ? '🎁 GOG giveaway is live' : '🕓 No GOG giveaway right now')
        .setDescription(
          giveaway
            ? `${describeGiveaway(giveaway)}\n\nClaim it on GOG before it ends — it stays in your library.`
            : 'GOG is not running a limited-time giveaway at the moment. `!gogfree free` lists the permanently free catalogue.'
        )
        .setFooter({ text: 'Checked live against gog.com' })
        .setTimestamp();

      if (giveaway?.imageUrl) embed.setThumbnail(giveaway.imageUrl);

      return message.reply({ embeds: [embed] });
    }

    if (subcommand === 'free') {
      const limit = Number(args[1]) || 15;
      let listing;
      try {
        listing = await gogFreeGamesManager.fetchFreeGamesList({ limit: 48 });
      } catch (error) {
        return message.reply(`❌ GOG catalogue lookup failed: ${error.message}`);
      }

      return message.reply({
        embeds: [gogFreeGamesManager.buildFreeGamesEmbed(listing, { limit })],
      });
    }

    if (subcommand === 'set') {
      const channel =
        message.mentions.channels.first() || message.guild.channels.cache.get(args[1]);
      if (!channel) {
        return message.reply(
          '❌ Mention a valid text channel, for example `!gogfree set #game-alerts`.'
        );
      }

      if (!channel.isTextBased()) {
        return message.reply('❌ The GOG alert channel must be a text channel.');
      }

      const botMember = message.guild.members.me;
      if (!channel.permissionsFor(botMember).has(['SendMessages', 'EmbedLinks'])) {
        return message.reply(`❌ I need **Send Messages** and **Embed Links** in ${channel}.`);
      }

      const giveaway = await gogFreeGamesManager.enableAlerts(message.guild.id, channel.id);

      return message.reply(
        `✅ GOG giveaway alerts will now be sent to <#${channel.id}>.\n` +
          `Live now: ${describeGiveaway(giveaway)}\n` +
          'A giveaway that is already running is not posted on setup — use `!gogfree test` to post it now.'
      );
    }

    if (subcommand === 'remove' || subcommand === 'clear' || subcommand === 'disable') {
      await gogFreeGamesManager.disableAlerts(message.guild.id);
      return message.reply('✅ GOG giveaway alerts have been disabled for this server.');
    }

    if (subcommand === 'test') {
      const channel =
        message.mentions.channels.first() ||
        (config?.channelId ? message.guild.channels.cache.get(config.channelId) : null) ||
        message.channel;

      if (!channel?.isTextBased()) {
        return message.reply('❌ I could not find a valid text channel for the test alert.');
      }

      let giveaway;
      try {
        giveaway = await gogFreeGamesManager.checkGiveaway();
      } catch (error) {
        return message.reply(`❌ GOG giveaway lookup failed: ${error.message}`);
      }

      if (!giveaway) {
        return message.reply(
          '❌ No GOG giveaway is running right now, so there is nothing to post. `!gogfree free` lists the permanently free catalogue.'
        );
      }

      await channel.send(gogFreeGamesManager.buildGiveawayAlert(giveaway));
      return message.reply(`✅ Sent the current GOG giveaway (${giveaway.title}) to ${channel}.`);
    }

    return message.reply(`❓ Unknown subcommand. Usage:\n\`\`\`\n${module.exports.usage}\n\`\`\``);
  },
};

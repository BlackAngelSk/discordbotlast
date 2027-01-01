const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
} = require('discord.js');
const settingsManager = require('../../utils/settingsManager');

module.exports = {
  name: 'welcomecard',
  description: 'Configure welcome cards for new members!',
  usage: '<enable/disable> [#channel]',
  aliases: ['welcome'],
  category: 'moderation',
  async execute(message, args) {
    try {
      // Check permissions
      if (!message.member.permissions.has('Administrator')) {
        return message.reply('❌ You need "Administrator" permission!');
      }

      const action = args[0]?.toLowerCase();

      if (!action || !['enable', 'disable'].includes(action)) {
        return message.reply(
          '❌ Usage: `!welcomecard enable <#channel>` or `!welcomecard disable`'
        );
      }

      if (action === 'enable') {
        // Try to get channel from mention first
        let channel = message.mentions.channels.first();

        // If no mention, try to find by ID or name
        if (!channel) {
          const channelArg = args[1];
          if (!channelArg) {
            return message.reply(
              '❌ Please specify a channel! Usage: `!welcomecard enable #channel` or `!welcomecard enable <channel-id>`'
            );
          }

          // Try to find by ID
          if (/^\d+$/.test(channelArg)) {
            channel = await message.guild.channels.fetch(channelArg).catch(() => null);
          }

          // If still not found, try to find by name
          if (!channel) {
            channel = message.guild.channels.cache.find(
              (c) => c.name.toLowerCase() === channelArg.toLowerCase() && c.isTextBased()
            );
          }
        }

        if (!channel) {
          return message.reply(
            '❌ Channel not found! Usage: `!welcomecard enable #channel` or `!welcomecard enable <channel-id>`'
          );
        }

        await settingsManager.set(message.guild.id, 'welcomeCardChannel', channel.id);

        const embed = new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle('✅ Welcome Cards Enabled')
          .setDescription(`New members will receive a welcome card in ${channel}!`);

        return message.reply({ embeds: [embed] });
      }

      if (action === 'disable') {
        await settingsManager.set(message.guild.id, 'welcomeCardChannel', null);

        const embed = new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('✅ Welcome Cards Disabled')
          .setDescription('New members will no longer receive welcome cards.');

        return message.reply({ embeds: [embed] });
      }
    } catch (error) {
      console.error('Error in welcomecard command:', error);
      message.reply('❌ An error occurred!');
    }
  },
};

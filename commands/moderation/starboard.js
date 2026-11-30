const { EmbedBuilder } = require('discord.js');

module.exports = {
  name: 'starboard',
  description: 'Configure the starboard for your server!',
  usage: '!starboard <set/remove> [#channel]',
  aliases: ['setstarboard'],
  category: 'moderation',
  async execute(message, args) {
    try {
      // Check permissions
      if (!message.member.permissions.has('ManageChannels')) {
        return message.reply('❌ You need "Manage Channels" permission!');
      }

      const action = args[0]?.toLowerCase();

      if (!action || !['set', 'remove'].includes(action)) {
        return message.reply('❌ Usage: `!starboard set <#channel>` or `!starboard remove`');
      }

      if (action === 'set') {
        const channel = message.mentions.channels.first();
        if (!channel) {
          return message.reply('❌ Please specify a channel! Usage: `!starboard set #starboard`');
        }

        // Store through settingsManager: writing data/settings.json directly was
        // overwritten by the manager's in-memory map on the next settings save.
        const settingsManager = require('../../utils/settingsManager');
        await settingsManager.set(message.guild.id, 'starboardChannel', channel.id);

        const embed = new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle('✅ Starboard Configured')
          .setDescription(
            `Starboard channel set to ${channel}\n\nMessages with ⭐ reactions will be posted here!`
          );

        return message.reply({ embeds: [embed] });
      }

      if (action === 'remove') {
        const settingsManager = require('../../utils/settingsManager');
        await settingsManager.set(message.guild.id, 'starboardChannel', null);

        const embed = new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('✅ Starboard Removed')
          .setDescription('The starboard has been disabled for this server.');

        return message.reply({ embeds: [embed] });
      }
    } catch (error) {
      console.error('Error in starboard command:', error);
      message.reply('❌ An error occurred!');
    }
  },
};

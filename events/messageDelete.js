const { Events } = require('discord.js');
const loggingManager = require('../utils/loggingManager');

module.exports = {
  name: Events.MessageDelete,
  async execute(message, client) {
    try {
      // Ignore DMs
      if (!message.guild) return;

      const target = message.partial ? await message.fetch().catch(() => message) : message;
      loggingManager.logMessageDelete(target, client);
    } catch (error) {
      console.error('Error in messageDelete event:', error);
    }
  },
};

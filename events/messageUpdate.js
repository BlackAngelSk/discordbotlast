const { Events } = require('discord.js');
const loggingManager = require('../utils/loggingManager');

module.exports = {
  name: Events.MessageUpdate,
  async execute(oldMessage, newMessage, client) {
    try {
      // Ignore DMs
      if (!newMessage.guild) return;

      const before = oldMessage.partial
        ? await oldMessage.fetch().catch(() => oldMessage)
        : oldMessage;
      const after = newMessage.partial
        ? await newMessage.fetch().catch(() => newMessage)
        : newMessage;

      // Ignore if content is the same (embeds updating, etc)
      if (before.content === after.content) return;

      loggingManager.logMessageEdit(before, after, client);
    } catch (error) {
      console.error('Error in messageUpdate event:', error);
    }
  },
};

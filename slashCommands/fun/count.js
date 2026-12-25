const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const countGame = require('../../commands/fun/count');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('count')
    .setDescription('Start a counting game in the channel'),

  async execute(interaction) {
    const channelId = interaction.channelId;
    const guildId = interaction.guildId;

    // The counting itself is handled by the message handler in
    // commands/fun/count.js — one state, one save file. /count used to keep its
    // own in-memory Map and a message collector, so a slash-started game and the
    // persisted one counted independently and disagreed on the next number.
    const { created, gameState } = await countGame.startGame(guildId, channelId);

    if (!created) {
      return interaction.reply({
        content: `♻️ Counting game is already active. Continue with **${gameState.currentNumber + 1}**.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.reply(
      '🎮 **Counting Game Started!**\n\n**How to play:**\n- Users count sequentially: 1, 2, 3, 4...\n- Each user must count after a different user\n- Wrong number resets the game back to `1`\n\nReady? Start counting with `1`!'
    );
  },
};

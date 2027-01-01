const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const relationshipManager = require('../../utils/relationshipManager');
const achievementManager = require('../../utils/achievementManager');

module.exports = {
  data: new SlashCommandBuilder().setName('accept').setDescription('Accept a marriage proposal'),

  async execute(interaction) {
    try {
      const proposals = relationshipManager.getPendingProposals(
        interaction.guild.id,
        interaction.user.id
      );

      if (proposals.length === 0) {
        return interaction.reply({
          content: "❌ You don't have any pending proposals!",
          flags: MessageFlags.Ephemeral,
        });
      }

      if (proposals.length > 1) {
        return interaction.reply({
          content: '❌ You have multiple proposals! Use `!accept @user` to choose one.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const proposerId = proposals[0].proposerId;
      const result = await relationshipManager.acceptProposal(
        interaction.guild.id,
        interaction.user.id,
        proposerId
      );

      if (!result.success) {
        return interaction.reply({
          content: '❌ That proposal could not be accepted — one of you may already be married.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await Promise.all([
        achievementManager.syncUser(interaction.guild.id, interaction.user.id),
        achievementManager.syncUser(interaction.guild.id, proposerId).catch(() => {}),
      ]);

      const embed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle('💒 Married!')
        .setDescription(
          `Congratulations! ${interaction.user} and <@${proposerId}> are now married! 💍💕`
        )
        .setImage('https://media.giphy.com/media/MOWPkhRAUbR7i/giphy.gif')
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
    } catch (error) {
      console.error('Error in accept command:', error);
      await interaction.reply({
        content: '❌ An error occurred while accepting the proposal!',
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};

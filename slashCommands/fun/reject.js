const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const relationshipManager = require('../../utils/relationshipManager');

module.exports = {
  data: new SlashCommandBuilder().setName('reject').setDescription('Reject a marriage proposal'),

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
          content: '❌ You have multiple proposals! Use `!reject @user` to choose one.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const proposerId = proposals[0].proposerId;
      const result = await relationshipManager.rejectProposal(
        interaction.guild.id,
        interaction.user.id,
        proposerId
      );

      if (!result.success) {
        return interaction.reply({
          content: "❌ You don't have any pending proposals!",
          flags: MessageFlags.Ephemeral,
        });
      }

      const embed = new EmbedBuilder()
        .setColor(0xff0000)
        .setTitle('💔 Proposal Rejected')
        .setDescription(`${interaction.user} has rejected <@${proposerId}>'s proposal.`)
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
    } catch (error) {
      console.error('Error in reject command:', error);
      await interaction.reply({
        content: '❌ An error occurred while rejecting the proposal!',
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};

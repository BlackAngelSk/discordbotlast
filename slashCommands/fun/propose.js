const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const relationshipManager = require('../../utils/relationshipManager');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('propose')
    .setDescription('Propose marriage to someone!')
    .addUserOption((option) =>
      option.setName('user').setDescription('The user to propose to').setRequired(true)
    ),

  async execute(interaction) {
    try {
      const user = interaction.options.getUser('user');

      if (user.id === interaction.user.id) {
        return interaction.reply({
          content: '❌ You cannot propose to yourself!',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (user.bot) {
        return interaction.reply({
          content: '❌ You cannot propose to a bot!',
          flags: MessageFlags.Ephemeral,
        });
      }

      const proposal = await relationshipManager.propose(
        interaction.guild.id,
        interaction.user.id,
        user.id
      );

      if (!proposal.success) {
        if (proposal.reason === 'oneAlreadyMarried') {
          return interaction.reply({
            content: '❌ One of you is already married!',
            flags: MessageFlags.Ephemeral,
          });
        } else if (proposal.reason === 'proposalExists') {
          return interaction.reply({
            content: '❌ There is already a pending proposal between you two!',
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.reply({
          content: '❌ Could not create that proposal.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const embed = new EmbedBuilder()
        .setColor(0xff69b4)
        .setTitle('💍 Marriage Proposal!')
        .setDescription(`${interaction.user} is asking ${user} to marry them! 💕`)
        .addFields(
          { name: 'Accept', value: 'React with ✅ or use `/accept`', inline: false },
          { name: 'Reject', value: 'React with ❌ or use `/reject`', inline: false },
          { name: 'Expires in', value: '24 hours', inline: false }
        )
        .setImage(user.displayAvatarURL({ dynamic: true }))
        .setFooter({ text: 'React quickly to respond to this proposal!' })
        .setTimestamp();

      const response = await interaction.reply({ embeds: [embed], withResponse: true });
      const sentMessage = response?.resource?.message || response;
      await sentMessage.react('✅');
      await sentMessage.react('❌');
    } catch (error) {
      console.error('Error in propose command:', error);
      if (!interaction.replied) {
        await interaction.reply({
          content: '❌ An error occurred while processing the proposal!',
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  },
};

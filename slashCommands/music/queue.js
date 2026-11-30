const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');

module.exports = {
  data: new SlashCommandBuilder().setName('queue').setDescription('View the current music queue'),

  async execute(interaction) {
    const queue = interaction.client.queues.get(interaction.guild.id);

    if (!queue || (!queue.currentSong && queue.songs.length === 0)) {
      return interaction.reply({
        content: '❌ The queue is empty!',
        flags: MessageFlags.Ephemeral,
      });
    }

    const embed = new EmbedBuilder().setColor(0x5865f2).setTitle('🎵 Music Queue');

    if (queue.currentSong) {
      embed.setDescription(
        `**Now Playing:**\n[${queue.currentSong.title}](${queue.currentSong.url})\nRequested by: ${queue.currentSong.requester}`
      );
      if (queue.currentSong.thumbnail) embed.setThumbnail(queue.currentSong.thumbnail);
    }

    if (queue.songs.length > 0) {
      let queueList = '';
      for (let i = 0; i < Math.min(10, queue.songs.length); i++) {
        queueList += `**${i + 1}.** [${queue.songs[i].title}](${queue.songs[i].url})\n`;
      }
      if (queue.songs.length > 10) {
        queueList += `\n*...and ${queue.songs.length - 10} more songs*`;
      }
      embed.addFields({ name: 'Up Next', value: queueList });
    }

    embed.setFooter({
      text: `Total songs: ${queue.songs.length + (queue.currentSong ? 1 : 0)} | Loop: ${queue.loop && queue.loop !== 'off' ? 'On' : 'Off'}`,
    });

    await interaction.reply({ embeds: [embed] });
  },
};

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show the currently playing song'),

  async execute(interaction) {
    const queue = interaction.client.queues.get(interaction.guild.id);

    // playNext() shifts the playing track into currentSong, so songs[] only ever
    // holds what is still queued.
    if (!queue || !queue.connection || !queue.currentSong) {
      return interaction.reply({
        content: '❌ There is no music playing!',
        flags: MessageFlags.Ephemeral,
      });
    }

    const song = queue.currentSong;

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('🎵 Now Playing')
      .setDescription(`[${song.title}](${song.url})`)
      .setThumbnail(song.thumbnail)
      .addFields(
        { name: 'Duration', value: song.duration || 'Unknown', inline: true },
        { name: 'Requested by', value: `${song.requester}`, inline: true }
      )
      .setFooter({
        text: `Volume: ${Math.round(queue.volume * 100)}% | Loop: ${queue.loop && queue.loop !== 'off' ? 'On' : 'Off'}`,
      });

    await interaction.reply({ embeds: [embed] });
  },
};

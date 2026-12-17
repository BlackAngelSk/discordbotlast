'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const gameStatsManager = require('../../utils/gameStatsManager');
const { PokerTableManager } = require('../../utils/pokerTableManager');
const { createTableLobby } = require('../../commands/fun/poker');

const PHASE_LABEL = {
  waiting: 'Lobby',
  preflop: 'Pre-flop',
  flop: 'Flop',
  turn: 'Turn',
  river: 'River',
  showdown: 'Showdown',
};

module.exports = {
  data: new SlashCommandBuilder()
    .setName('poker')
    .setDescription("Multiplayer Texas Hold'em — chips only, no coins")
    .addSubcommand((sub) =>
      sub
        .setName('create')
        .setDescription('Open a poker table here (your avatar takes a seat)')
        .addIntegerOption((opt) =>
          opt
            .setName('seats')
            .setDescription('How many seats (default 6)')
            .setMinValue(2)
            .setMaxValue(8)
            .setRequired(false)
        )
    )
    .addSubcommand((sub) => sub.setName('status').setDescription('Show the poker table you are at'))
    .addSubcommand((sub) =>
      sub
        .setName('stats')
        .setDescription('Poker record for you or another player')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Player to look up').setRequired(false)
        )
    ),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    try {
      if (sub === 'create') return await createPokerTable(interaction);
      if (sub === 'status') return await pokerStatus(interaction);
      if (sub === 'stats') return await pokerStats(interaction);
    } catch (error) {
      console.error('Error in /poker:', error);
      const payload = {
        content: '❌ Something went wrong. Try `!poker` for the prefix version.',
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  },
};

async function createPokerTable(interaction) {
  if (!interaction.guildId || !interaction.channel) {
    return interaction.reply({
      content: '❌ Poker only works inside a server channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  // The lobby render fetches avatars and draws a PNG, so ack first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const sent = await createTableLobby(interaction, {
      seats: interaction.options.getInteger('seats'),
    });
    return interaction.editReply({
      content: `♠ Table opened — jump in here: ${sent.url}`,
    });
  } catch (error) {
    return interaction.editReply({ content: `❌ ${error.message}` });
  }
}

async function pokerStatus(interaction) {
  const table =
    PokerTableManager.getUserTable(interaction.user.id) ||
    PokerTableManager.getRunningTable(interaction.guildId, interaction.channelId);

  if (!table) {
    return interaction.reply({
      content: '❌ No poker table here. Open one with `/poker create`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const players = table.getAllPlayers();
  const embed = new EmbedBuilder()
    .setColor(table.gameStarted ? 0x0f7a4d : 0x22c55e)
    .setTitle(
      table.gameStarted ? `♠ Texas Hold’em · ${PHASE_LABEL[table.gamePhase]}` : '♠ Poker lobby'
    )
    .setDescription(
      table.gameStarted
        ? `Pot **${table.pot}** · current bet **${table.currentBet}** · hand **#${table.handNumber}**`
        : `**${players.length}/${table.maxSeats}** seats · blinds ${table.smallBlind}/${table.bigBlind}`
    )
    .addFields({
      name: 'Players',
      value:
        players
          .map(
            (player) =>
              `\`${player.seatIndex + 1}\` ${player.username} — ${player.chips} chips` +
              (player.folded ? ' ❌' : '')
          )
          .join('\n') || '—',
    })
    .setFooter({ text: 'Chips only — no coins' });

  const turn = table.gameStarted ? table.getCurrentPlayer() : null;
  if (turn) embed.addFields({ name: 'To act', value: turn.username, inline: true });

  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function pokerStats(interaction) {
  const target = interaction.options.getUser('user') || interaction.user;
  const stats = gameStatsManager.getStats(target.id);

  if (!stats || !stats.poker || stats.poker.wins + stats.poker.losses + stats.poker.ties === 0) {
    return interaction.reply({
      content: `❌ No poker hands recorded for **${target.username}** yet.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const poker = stats.poker;
  const total = poker.wins + poker.losses + poker.ties;
  const winRate = ((poker.wins / total) * 100).toFixed(1);

  const embed = new EmbedBuilder()
    .setColor(0x0f7a4d)
    .setTitle(`🃏 Poker stats · ${target.username}`)
    .addFields(
      { name: '🏆 Wins', value: `${poker.wins}`, inline: true },
      { name: '❌ Losses', value: `${poker.losses}`, inline: true },
      { name: '🤝 Ties', value: `${poker.ties}`, inline: true },
      { name: '📊 Win rate', value: `${winRate}%`, inline: true },
      { name: '🎮 Hands', value: `${total}`, inline: true }
    )
    .setThumbnail(target.displayAvatarURL({ extension: 'png', size: 128 }))
    .setFooter({ text: 'Chips only — no coins are won or lost' });

  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

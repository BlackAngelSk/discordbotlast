'use strict';

/**
 * Multiplayer Texas Hold'em — chips only, no coins.
 *
 * Every player gets the same free starting stack when they sit down, so the
 * game never touches the economy: no buy-in, no balance check, no refunds.
 * The table itself is rendered as a picture (utils/games/pokerTableRenderer)
 * with each player's Discord avatar sitting in their seat.
 */

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const gameStatsManager = require('../../utils/gameStatsManager');
const { PokerTableManager, clampInt } = require('../../utils/pokerTableManager');
const { pokerTableAttachment } = require('../../utils/games/pokerTableRenderer');
const { pokerHandAttachment } = require('../../utils/cardBoardRenderer');
const {
  evaluateHand,
  compareHands,
  describeHand,
} = require('../../utils/games/pokerHandEvaluator');
const { formatCards } = require('../../utils/games/playingCards');

const TURN_SECONDS = 45;
const LOBBY_MS = 10 * 60 * 1000;
const NEXT_HAND_MS = 2 * 60 * 1000;
const MODAL_MS = 90 * 1000;

const COLOR = {
  lobby: 0x22c55e,
  table: 0x0f7a4d,
  turn: 0xfbbf24,
  win: 0x22c55e,
  end: 0x64748b,
};

const PHASE_LABEL = {
  waiting: 'Lobby',
  preflop: 'Pre-flop',
  flop: 'Flop',
  turn: 'Turn',
  river: 'River',
  showdown: 'Showdown',
};

module.exports = {
  name: 'poker',
  description:
    "Multiplayer Texas Hold'em with your Discord avatar at the table — chips only, no coins.",
  usage:
    '!poker create [seats] - Open a table (2-8 seats)\n!poker join - Sit down at the table in this channel\n!poker start - Host deals the first hand\n!poker status - Show the current table\n!poker hand - Your hole cards (DM)\n!poker leave - Leave the table\n!poker list - Tables waiting in this channel\n!poker stats [user] / !poker leaderboard',
  aliases: ['holdem', 'txpoker'],
  category: 'fun',

  async execute(message, args) {
    if (!message.guild) {
      return message.reply(
        '❌ Poker needs a server channel — it uses member avatars for the table.'
      );
    }

    PokerTableManager.cleanupInactiveTables();

    const sub = (args[0] || '').toLowerCase();
    switch (sub) {
      case 'create':
      case 'host':
        return createTable(message, args);
      case 'join':
        return joinTable(message);
      case 'list':
      case 'tables':
        return listTables(message);
      case 'start':
      case 'deal':
        return startTable(message);
      case 'status':
      case 'table':
        return showStatus(message);
      case 'hand':
      case 'cards':
        return showMyCards(message);
      case 'leave':
        return leaveTable(message);
      case 'end':
      case 'close':
        return closeTable(message);
      case 'stats':
        return pokerStats(message, args);
      case 'leaderboard':
      case 'top':
        return pokerLeaderboard(message);
      default:
        return sendHelp(message);
    }
  },

  // Shared with the slash command so both surfaces open the same lobby.
  createTableLobby,
};

// ────────────────────────────────────────────
// Help
// ────────────────────────────────────────────

function sendHelp(message) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.table)
    .setTitle('♠ Texas Hold’em Poker')
    .setDescription(
      'Multiplayer poker for this channel — **chips only, no coins**. ' +
        'Everyone starts with the same free stack and plays for bragging rights.\n\n' +
        'Your avatar sits in your seat, and the table picture updates on every action.'
    )
    .addFields(
      {
        name: '🪑 Table',
        value:
          '`!poker create [2-8]` — open a table (default 6 seats)\n' +
          '`!poker join` — sit down at the table in this channel\n' +
          '`!poker list` — tables waiting here\n' +
          '`!poker start` — host deals the first hand\n' +
          '`!poker leave` · `!poker end`',
        inline: false,
      },
      {
        name: '🎴 At the table',
        value:
          '`!poker status` — redraw the current table\n' +
          '`!poker hand` — your hole cards in a DM\n' +
          'Buttons handle fold / check / call / raise / all-in',
        inline: false,
      },
      {
        name: '🏆 Stats',
        value:
          '`!poker stats [user]` — hands won, lost, tied\n`!poker leaderboard` — server top 10',
        inline: false,
      }
    )
    .setFooter({ text: 'Blinds 10/20 · 1,000 chip stack · no coins change hands' });

  return message.reply({ embeds: [embed] });
}

// ────────────────────────────────────────────
// Table creation & joining
// ────────────────────────────────────────────

async function createTable(message, args) {
  if (PokerTableManager.getUserTable(message.author.id)) {
    return message.reply('❌ You are already at a table. Use `!poker leave` first.');
  }

  const cooldown = PokerTableManager.getCreateCooldown(message.author.id);
  if (cooldown > 0) {
    return message.reply(`⏳ Give it ${Math.ceil(cooldown / 1000)}s before opening another table.`);
  }

  const seats = clampInt(args[1], 2, 8, 6);
  const table = PokerTableManager.createTable(message.guild.id, message.channel.id, {
    maxSeats: seats,
  });

  const seated = PokerTableManager.addPlayerToTable(
    table.tableId,
    message.author.id,
    displayName(message.member, message.author),
    { avatarUrl: avatarUrlOf(message.member, message.author) }
  );

  if (!seated.ok) {
    PokerTableManager.closeTable(table.tableId);
    return message.reply(`❌ ${seated.error}`);
  }

  PokerTableManager.setCreateCooldown(message.author.id);

  const sent = await message.reply(await buildLobbyPayload(table));
  table.messageId = sent.id;
  attachLobbyCollector(sent, table);
  return sent;
}

async function createTableLobby(interaction, options = {}) {
  const guildId = interaction.guildId;
  const channel = interaction.channel;
  if (!channel || !guildId) throw new Error('Poker needs a server text channel.');

  if (PokerTableManager.getUserTable(interaction.user.id)) {
    throw new Error('You are already at a poker table. Finish that game first.');
  }

  const table = PokerTableManager.createTable(guildId, channel.id, {
    maxSeats: clampInt(options.seats, 2, 8, 6),
  });

  const seated = PokerTableManager.addPlayerToTable(
    table.tableId,
    interaction.user.id,
    displayName(interaction.member, interaction.user),
    { avatarUrl: avatarUrlOf(interaction.member, interaction.user) }
  );
  if (!seated.ok) {
    PokerTableManager.closeTable(table.tableId);
    throw new Error(seated.error);
  }

  PokerTableManager.setCreateCooldown(interaction.user.id);

  const sent = await channel.send(await buildLobbyPayload(table));
  table.messageId = sent.id;
  attachLobbyCollector(sent, table);
  return sent;
}

async function joinTable(message) {
  if (PokerTableManager.getUserTable(message.author.id)) {
    return message.reply('❌ You are already at a table. Use `!poker leave` first.');
  }

  const table = PokerTableManager.getWaitingTable(message.guild.id, message.channel.id);
  if (!table) {
    return message.reply(
      '❌ No table waiting in this channel. Open one with `!poker create` or check `!poker list`.'
    );
  }

  const seated = PokerTableManager.addPlayerToTable(
    table.tableId,
    message.author.id,
    displayName(message.member, message.author),
    { avatarUrl: avatarUrlOf(message.member, message.author) }
  );
  if (!seated.ok) return message.reply(`❌ ${seated.error}`);

  await refreshLobbyMessage(message.channel, table);

  return message.reply(
    `✅ You are in seat **${seated.player.seatIndex + 1}** with **${seated.player.chips}** chips. ` +
      `Waiting for the host to start.`
  );
}

async function listTables(message) {
  const tables = Array.from(PokerTableManager.tables.values()).filter(
    (t) => t.guildId === message.guild.id && t.channelId === message.channel.id && !t.gameStarted
  );

  if (tables.length === 0) {
    return message.reply('❌ No tables waiting in this channel. Open one with `!poker create`.');
  }

  const lines = tables.map((table, index) => {
    const host = table.getPlayer(table.hostId);
    return (
      `**${index + 1}.** ${table.getTotalPlayers()}/${table.maxSeats} seats · ` +
      `blinds ${table.smallBlind}/${table.bigBlind} · host ${host ? host.username : 'unknown'}`
    );
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR.lobby)
    .setTitle('🪑 Poker tables in this channel')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Join with !poker join' });

  return message.reply({ embeds: [embed] });
}

// ────────────────────────────────────────────
// Lobby
// ────────────────────────────────────────────

function lobbyState(table) {
  const seated = table.getAllPlayers();
  return {
    maxSeats: table.maxSeats,
    phaseLabel: 'lobby',
    showCards: false,
    showBets: false,
    showPot: false,
    smallBlind: table.smallBlind,
    bigBlind: table.bigBlind,
    note:
      seated.length < 2
        ? `Waiting for players · ${seated.length}/${table.maxSeats} seats`
        : `${seated.length}/${table.maxSeats} seats · host can start`,
    players: seated.map((player) => ({
      seatIndex: player.seatIndex,
      username: player.username,
      avatarUrl: player.avatarUrl,
      chips: player.chips,
    })),
  };
}

async function buildLobbyPayload(table, options = {}) {
  const seated = table.getAllPlayers();
  const host = table.getPlayer(table.hostId);
  const file = await pokerTableAttachment(lobbyState(table), 'poker-table.png');

  const seatList =
    seated.length > 0
      ? seated
          .map(
            (player) =>
              `\`${player.seatIndex + 1}\` ${player.username}` +
              (player.userId === table.hostId ? ' 👑' : '')
          )
          .join('\n')
      : 'Nobody yet';

  const embed = new EmbedBuilder()
    .setColor(COLOR.lobby)
    .setTitle('♠ Poker Table · Lobby')
    .setDescription(
      `**${host ? host.username : 'Unknown'}** is hosting.\n` +
        `Blinds **${table.smallBlind}/${table.bigBlind}** · stack **${table.startingStack}** chips · ` +
        '**chips only, no coins**'
    )
    .addFields(
      { name: 'Seats', value: `${seated.length}/${table.maxSeats}`, inline: true },
      { name: 'Stack', value: `${table.startingStack}`, inline: true },
      { name: 'Blinds', value: `${table.smallBlind}/${table.bigBlind}`, inline: true },
      { name: 'Seated', value: seatList, inline: false }
    )
    .setFooter({ text: 'Click Join to sit down — your avatar lands on the table.' });

  if (file) embed.setImage('attachment://poker-table.png');

  const payload = { embeds: [embed] };
  if (options.components !== false) payload.components = [lobbyButtons(table)];
  if (file) payload.files = [file];
  return payload;
}

function lobbyButtons(table) {
  const full = table.getTotalPlayers() >= table.maxSeats;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`poker_tbl_join_${table.tableId}`)
      .setLabel(full ? 'Table full' : 'Join table')
      .setEmoji('🪑')
      .setStyle(ButtonStyle.Success)
      .setDisabled(full),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_start_${table.tableId}`)
      .setLabel('Start hand')
      .setEmoji('▶️')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(table.getTotalPlayers() < 2),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_leave_${table.tableId}`)
      .setLabel('Leave')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary)
  );
}

async function refreshLobbyMessage(channel, table) {
  if (!table.messageId) return;
  const message = await channel.messages.fetch(table.messageId).catch(() => null);
  if (!message) return;
  await message.edit(await buildLobbyPayload(table)).catch(() => {});
}

function attachLobbyCollector(message, table) {
  const collector = message.createMessageComponentCollector({ time: LOBBY_MS });
  let starting = false;

  collector.on('collect', async (interaction) => {
    if (!interaction.customId.includes(table.tableId)) return;

    if (interaction.customId.startsWith('poker_tbl_join_')) {
      await interaction.deferUpdate().catch(() => {});
      const seated = PokerTableManager.addPlayerToTable(
        table.tableId,
        interaction.user.id,
        displayName(interaction.member, interaction.user),
        { avatarUrl: avatarUrlOf(interaction.member, interaction.user) }
      );

      if (!seated.ok) {
        await interaction
          .followUp({ content: `❌ ${seated.error}`, flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }

      await message.edit(await buildLobbyPayload(table)).catch(() => {});
      await interaction
        .followUp({
          content: `🪑 Seat **${seated.player.seatIndex + 1}** is yours — **${
            seated.player.chips
          }** chips.`,
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => {});
      return;
    }

    if (interaction.customId.startsWith('poker_tbl_start_')) {
      if (interaction.user.id !== table.hostId) {
        return interaction.reply({
          content: '❌ Only the host can start the hand.',
          flags: MessageFlags.Ephemeral,
        });
      }
      if (table.getTotalPlayers() < 2) {
        return interaction.reply({
          content: '❌ You need at least two players to start.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.deferUpdate().catch(() => {});
      starting = true;
      collector.stop('start');
      await runHand(message.channel, table, message);
      return;
    }

    if (interaction.customId.startsWith('poker_tbl_leave_')) {
      if (!table.getPlayer(interaction.user.id)) {
        return interaction.reply({
          content: '❌ You are not seated here.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.deferUpdate().catch(() => {});
      PokerTableManager.removePlayerFromTable(interaction.user.id);

      if (table.getTotalPlayers() === 0) {
        PokerTableManager.closeTable(table.tableId);
        await message
          .edit({
            embeds: [
              new EmbedBuilder()
                .setColor(COLOR.end)
                .setTitle('♠ Poker Table · closed')
                .setDescription('Everybody left — open a new table with `!poker create`.'),
            ],
            components: [],
          })
          .catch(() => {});
        return;
      }

      await message.edit(await buildLobbyPayload(table)).catch(() => {});
    }
  });

  collector.on('end', async (_collected, reason) => {
    if (starting || reason === 'start') return;

    const live = PokerTableManager.getTable(table.tableId);
    if (!live || live.gameStarted) return;

    PokerTableManager.closeTable(table.tableId);
    await message
      .edit({
        embeds: [
          new EmbedBuilder()
            .setColor(COLOR.end)
            .setTitle('♠ Poker Table · lobby closed')
            .setDescription(
              'The lobby timed out after 10 minutes. Open a new one with `!poker create`.'
            ),
        ],
        components: [],
      })
      .catch(() => {});
  });
}

// ────────────────────────────────────────────
// Hand loop
// ────────────────────────────────────────────

async function startTable(message) {
  const table = PokerTableManager.getUserTable(message.author.id);
  if (!table) return message.reply('❌ You are not at a table. Open one with `!poker create`.');
  if (table.gameStarted) return message.reply('❌ A hand is already running.');
  if (table.hostId !== message.author.id) {
    return message.reply('❌ Only the host can start the hand.');
  }
  if (table.getTotalPlayers() < 2) {
    return message.reply('❌ You need at least two players to start.');
  }

  const tableMessage = table.messageId
    ? await message.channel.messages.fetch(table.messageId).catch(() => null)
    : null;
  if (!tableMessage) return message.reply('❌ The table message is gone. Open a new table.');

  return runHand(message.channel, table, tableMessage);
}

async function runHand(channel, table, tableMessage) {
  if (!table.startHand()) {
    await channel
      .send('❌ Not enough players with chips left — the session is over.')
      .catch(() => {});
    return endSession(table, tableMessage);
  }

  await dealHoleCards(channel.guild, table);

  const streets = ['preflop', 'flop', 'turn', 'river'];
  for (const street of streets) {
    if (street === 'flop') table.dealFlop();
    if (street === 'turn') table.dealTurn();
    if (street === 'river') table.dealRiver();

    table.lastActionText = null;
    await renderTableState(tableMessage, table, {
      note: `Dealing ${PHASE_LABEL[street].toLowerCase()}…`,
      phaseLabel: PHASE_LABEL[street],
    });

    if (table.getActivePlayers().length > 1) {
      await bettingRound(channel, table, tableMessage);
    }
    if (table.getActivePlayers().length <= 1) break;
  }

  return finishHand(channel, table, tableMessage);
}

async function bettingRound(channel, table, tableMessage) {
  let guard = 0;

  while (guard++ < 250) {
    const actionable = table.getActionablePlayers();
    if (actionable.length === 0) break;
    if (table.isBettingRoundComplete()) break;

    const player = table.getCurrentPlayer();
    if (!player) break;
    if (player.folded || player.allIn) {
      table.nextPlayer();
      continue;
    }

    const result = await promptTurn(channel, table, tableMessage, player);

    if (!result.acted) {
      const toCall = table.currentBet - player.bet;
      if (toCall > 0) {
        table.playerFold(player.userId);
        table.lastActionText = `⏱️ **${player.username}** ran out of time and folded.`;
      } else {
        table.playerCheck(player.userId);
        table.lastActionText = `⏱️ **${player.username}** ran out of time and checked.`;
      }
    }

    if (table.getActivePlayers().length <= 1) break;
    if (table.isBettingRoundComplete()) break;
    table.nextPlayer();
  }
}

async function promptTurn(channel, table, tableMessage, player) {
  const note = `▶️ <@${player.userId}> to act · ${TURN_SECONDS}s`;

  await renderTableState(tableMessage, table, {
    note,
    phaseLabel: PHASE_LABEL[table.gamePhase],
    turnUserId: player.userId,
    components: [...buildActionRow(table, player), buildUtilityRow(table)],
  });

  return new Promise((resolve) => {
    let collector = null;
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (collector) collector.stop('acted');
      resolve(value);
    };

    collector = tableMessage.createMessageComponentCollector({
      time: TURN_SECONDS * 1000,
      filter: (i) => i.customId.includes(table.tableId),
    });

    collector.on('collect', async (interaction) => {
      const id = interaction.customId;

      if (id.startsWith('poker_tbl_hand_')) {
        await sendHandEphemeral(interaction, table);
        return;
      }

      if (id.startsWith('poker_tbl_modal_')) {
        if (interaction.user.id !== player.userId) {
          return interaction.reply({
            content: `❌ It is **${player.username}**'s turn.`,
            flags: MessageFlags.Ephemeral,
          });
        }

        if (collector) collector.resetTimer({ time: MODAL_MS });

        const modalId = `poker_tbl_raise_${table.tableId}`;
        const min = table.getMinRaise();
        const max = player.bet + player.chips;
        const modal = new ModalBuilder().setCustomId(modalId).setTitle('Raise to');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('amount')
              .setLabel(`Total bet (${min} – ${max})`)
              .setStyle(TextInputStyle.Short)
              .setPlaceholder(String(min))
              .setRequired(true)
          )
        );

        await interaction.showModal(modal).catch(() => {});
        const submitted = await interaction
          .awaitModalSubmit({
            time: MODAL_MS,
            filter: (i) => i.customId === modalId && i.user.id === player.userId,
          })
          .catch(() => null);
        if (!submitted) return;

        const raw = submitted.fields.getTextInputValue('amount').replace(/[^0-9]/g, '');
        const target = Number.parseInt(raw, 10);
        const problem = validateRaise(table, player, target);
        if (problem) {
          return submitted.reply({ content: `❌ ${problem}`, flags: MessageFlags.Ephemeral });
        }

        table.playerBet(player.userId, target - player.bet);
        table.lastActionText = `⬆️ **${player.username}** raised to **${formatChips(target)}**.`;
        await submitted
          .reply({
            content: `⬆️ Raised to **${formatChips(target)}**.`,
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => {});
        finish({ acted: true, raised: true });
        return;
      }

      if (!id.startsWith('poker_tbl_act_')) return;

      if (interaction.user.id !== player.userId) {
        return interaction.reply({
          content: `❌ It is **${player.username}**'s turn.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      const actionPart = id.slice(`poker_tbl_act_${table.tableId}_`.length);
      const beforeBet = table.currentBet;
      const result = applyAction(table, player, actionPart);

      if (!result.ok) {
        return interaction.reply({ content: `❌ ${result.error}`, flags: MessageFlags.Ephemeral });
      }

      table.lastActionText = result.text;
      await interaction.deferUpdate().catch(() => {});
      finish({ acted: true, raised: table.currentBet > beforeBet });
    });

    collector.on('end', (_collected, reason) => {
      if (reason !== 'acted') finish({ acted: false, raised: false });
    });
  });
}

function applyAction(table, player, actionPart) {
  if (actionPart === 'fold') {
    table.playerFold(player.userId);
    return { ok: true, text: `🚪 **${player.username}** folded.` };
  }

  if (actionPart === 'check') {
    if (!table.playerCheck(player.userId)) {
      return { ok: false, error: 'You cannot check — there is a bet to call.' };
    }
    return { ok: true, text: `✋ **${player.username}** checked.` };
  }

  if (actionPart === 'call') {
    const toCall = Math.max(0, table.currentBet - player.bet);
    if (toCall <= 0) return { ok: false, error: 'Nothing to call.' };
    const allIn = toCall >= player.chips;
    table.playerCall(player.userId);
    return {
      ok: true,
      text: allIn
        ? `💥 **${player.username}** called all-in for **${formatChips(toCall)}**.`
        : `📞 **${player.username}** called **${formatChips(toCall)}**.`,
    };
  }

  if (actionPart === 'allin') {
    const amount = player.chips;
    if (amount <= 0) return { ok: false, error: 'You have no chips left.' };
    table.playerBet(player.userId, amount);
    return {
      ok: true,
      text: `💥 **${player.username}** shoved all-in for **${formatChips(amount)}**.`,
    };
  }

  if (actionPart.startsWith('raise_')) {
    const target = Number.parseInt(actionPart.slice('raise_'.length), 10);
    const problem = validateRaise(table, player, target);
    if (problem) return { ok: false, error: problem };

    table.playerBet(player.userId, target - player.bet);
    return { ok: true, text: `⬆️ **${player.username}** raised to **${formatChips(target)}**.` };
  }

  return { ok: false, error: 'Unknown action.' };
}

function validateRaise(table, player, target) {
  if (!Number.isFinite(target) || target <= 0) return 'Enter a number.';

  const maxBet = player.bet + player.chips;
  if (target > maxBet)
    return `That is more than your stack — the maximum is ${formatChips(maxBet)}.`;
  if (target <= table.currentBet) {
    return `You must beat the current bet of ${formatChips(table.currentBet)}.`;
  }

  const isAllIn = target >= maxBet;
  const raiseSize = target - table.currentBet;
  if (!isAllIn && raiseSize < table.lastRaiseAmount) {
    return `The minimum raise is ${formatChips(table.lastRaiseAmount)} on top of ${formatChips(
      table.currentBet
    )}.`;
  }
  return null;
}

function buildActionRow(table, player) {
  const toCall = Math.max(0, table.currentBet - player.bet);
  const maxBet = player.bet + player.chips;
  const minRaise = Math.min(table.getMinRaise(), maxBet);
  const potRaise = Math.min(table.currentBet + table.pot + toCall, maxBet);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`poker_tbl_act_${table.tableId}_fold`)
      .setLabel('Fold')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_act_${table.tableId}_${toCall > 0 ? 'call' : 'check'}`)
      .setLabel(toCall > 0 ? `Call ${formatChips(toCall)}` : 'Check')
      .setEmoji(toCall > 0 ? '📞' : '✋')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_modal_${table.tableId}`)
      .setLabel('Raise…')
      .setEmoji('⬆️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_act_${table.tableId}_raise_${minRaise}`)
      .setLabel(`Min ${formatChips(minRaise)}`)
      .setStyle(ButtonStyle.Success)
      .setDisabled(minRaise <= table.currentBet),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_act_${table.tableId}_raise_${potRaise}`)
      .setLabel(`Pot ${formatChips(potRaise)}`)
      .setStyle(ButtonStyle.Success)
      .setDisabled(potRaise <= minRaise)
  );

  const second = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`poker_tbl_act_${table.tableId}_allin`)
      .setLabel(`All-in ${formatChips(player.chips)}`)
      .setEmoji('💥')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(player.chips <= 0 || maxBet <= table.currentBet),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_hand_${table.tableId}`)
      .setLabel('View my cards')
      .setEmoji('🃏')
      .setStyle(ButtonStyle.Secondary)
  );

  return [row, second];
}

function buildUtilityRow(table) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`poker_tbl_hand_${table.tableId}`)
      .setLabel('View my cards')
      .setEmoji('🃏')
      .setStyle(ButtonStyle.Secondary)
  );
}

// ────────────────────────────────────────────
// Showdown & next hand
// ────────────────────────────────────────────

async function finishHand(channel, table, tableMessage) {
  const active = table.getActivePlayers();
  const potTotal = table.pot;
  const payouts = new Map();
  const winners = [];
  const potLines = [];

  if (active.length === 1) {
    const winner = active[0];
    winner.chips += table.pot;
    payouts.set(winner.userId, table.pot);
    winners.push(winner);
    potLines.push(`Main pot **${formatChips(table.pot)}** → **${winner.username}**`);
  } else {
    const pots = table.calculatePots();
    for (let index = 0; index < pots.length; index++) {
      const pot = pots[index];
      const contenders = pot.eligiblePlayers
        .map((userId) => table.getPlayer(userId))
        .filter((player) => player && !player.folded)
        .map((player) => ({
          player,
          hand: evaluateHand([...player.hole, ...table.community]),
        }))
        .sort((a, b) => compareHands(b.hand, a.hand));

      if (contenders.length === 0) continue;

      const best = contenders[0].hand;
      const potWinners = contenders.filter((entry) => compareHands(entry.hand, best) === 0);
      const share = Math.floor(pot.amount / potWinners.length);
      let remainder = pot.amount % potWinners.length;

      for (const entry of potWinners) {
        let amount = share;
        if (remainder > 0) {
          amount += 1;
          remainder -= 1;
        }
        payouts.set(entry.player.userId, (payouts.get(entry.player.userId) || 0) + amount);
        entry.player.chips += amount;
        if (!winners.includes(entry.player)) winners.push(entry.player);
      }

      const label = pots.length === 1 ? 'Main pot' : index === 0 ? 'Main pot' : `Side pot ${index}`;
      potLines.push(
        `${label} **${formatChips(pot.amount)}** → ${potWinners
          .map((entry) => `**${entry.player.username}**`)
          .join(' & ')}`
      );
    }
  }

  // Safety net: side-pot rounding must never swallow chips. Anything left
  // over goes to the first remaining player so stacks always add up.
  const distributed = Array.from(payouts.values()).reduce((sum, amount) => sum + amount, 0);
  if (active.length > 0 && distributed < potTotal) {
    const fallback = active[0];
    const missing = potTotal - distributed;
    fallback.chips += missing;
    payouts.set(fallback.userId, (payouts.get(fallback.userId) || 0) + missing);
    if (!winners.includes(fallback)) winners.push(fallback);
  }

  // The pot has been handed out — clear it so the table picture and the
  // chip-conservation invariant both stay honest.
  table.pot = 0;

  const winnerIds = new Set(winners.map((player) => player.userId));
  await recordStats(table, winnerIds, winners.length);

  const winnerNames = winners.map((player) => player.username).join(' & ');
  const totalWon = Array.from(payouts.values()).reduce((sum, amount) => sum + amount, 0);
  const bestHand =
    winners.length > 0 ? evaluateHand([...winners[0].hole, ...table.community]) : null;

  table.gamePhase = 'showdown';
  table.lastActionText = null;

  await renderTableState(tableMessage, table, {
    note: `🏆 ${winnerNames} wins ${formatChips(totalWon)} chips`,
    phaseLabel: 'Showdown',
    revealAll: true,
    winnerIds,
    showBets: false,
    pot: totalWon,
    components: [],
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR.win)
    .setTitle(active.length === 1 ? '🎉 Hand complete' : '🃏 Showdown')
    .setDescription(
      `🏆 **${winnerNames}** takes **${formatChips(totalWon)}** chips` +
        (winners.length > 1 ? ' (split pot)' : '')
    )
    .addFields({ name: 'Board', value: formatCards(table.community), inline: false });

  if (bestHand && active.length > 1) {
    embed.addFields({
      name: 'Winning hand',
      value: `${describeHand(bestHand)} — ${formatCards(bestHand.cards)}`,
      inline: false,
    });
  }

  if (potLines.length > 0) {
    embed.addFields({ name: 'Pots', value: potLines.join('\n'), inline: false });
  }

  embed.addFields({
    name: 'Stacks',
    value: table
      .getAllPlayers()
      .map(
        (player) =>
          `${player.folded ? '❌' : '•'} **${player.username}** ${formatChips(player.chips)}` +
          (winnerIds.has(player.userId) ? ' 🏆' : '')
      )
      .join('\n'),
    inline: false,
  });

  embed.setFooter({ text: `Hand #${table.handNumber} · chips only — no coins` });

  const survivors = table.getAllPlayers().filter((player) => player.chips > 0);
  if (survivors.length < 2) {
    const champion = survivors[0];
    embed
      .setColor(COLOR.end)
      .setTitle('🏁 Game over')
      .setDescription(
        champion
          ? `🏆 **${champion.username}** takes the table with **${formatChips(champion.chips)}** chips.`
          : 'Everybody is out of chips.'
      );
    await tableMessage.edit({ embeds: [embed], components: [] }).catch(() => {});
    return endSession(table, tableMessage, { keepMessage: true });
  }

  const file = await pokerTableAttachment(
    gameState(table, {
      revealAll: true,
      winnerIds,
      showBets: false,
      note: `🏆 ${winnerNames} wins`,
    }),
    'poker-table.png'
  );
  if (file) {
    embed.setImage('attachment://poker-table.png');
    await tableMessage
      .edit({ embeds: [embed], files: [file], components: [nextHandButtons(table)] })
      .catch(() => {});
  } else {
    await tableMessage
      .edit({ embeds: [embed], components: [nextHandButtons(table)] })
      .catch(() => {});
  }

  return offerNextHand(channel, table, tableMessage);
}

async function recordStats(table, winnerIds, winnerCount) {
  for (const player of table.getAllPlayers()) {
    let result = 'loss';
    if (winnerIds.has(player.userId)) result = winnerCount > 1 ? 'tie' : 'win';
    await gameStatsManager.recordPoker(player.userId, result).catch(() => {});
  }
}

function nextHandEmbed(table, note) {
  const host = table.getPlayer(table.hostId);
  return new EmbedBuilder()
    .setColor(COLOR.table)
    .setTitle('🎴 Next hand?')
    .setDescription(
      `${note}\n**${host ? host.username : 'The host'}** deals the next hand when ready.`
    )
    .addFields({
      name: 'Stacks',
      value: table
        .getAllPlayers()
        .map((player) => `• **${player.username}** ${formatChips(player.chips)}`)
        .join('\n'),
    })
    .setFooter({ text: `Hand #${table.handNumber} · chips only — no coins` });
}

function nextHandButtons(table) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`poker_tbl_next_${table.tableId}`)
      .setLabel('Deal next hand')
      .setEmoji('🎴')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`poker_tbl_leave_${table.tableId}`)
      .setLabel('Leave table')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary)
  );
}

async function offerNextHand(channel, table, tableMessage) {
  table.resetForNextHand();

  return new Promise((resolve) => {
    let collector = null;
    let next = false;

    collector = tableMessage.createMessageComponentCollector({
      time: NEXT_HAND_MS,
      filter: (i) => i.customId.includes(table.tableId),
    });

    collector.on('collect', async (interaction) => {
      if (interaction.customId.startsWith('poker_tbl_next_')) {
        if (interaction.user.id !== table.hostId) {
          return interaction.reply({
            content: '❌ Only the host deals the next hand.',
            flags: MessageFlags.Ephemeral,
          });
        }

        await interaction.deferUpdate().catch(() => {});
        next = true;
        collector.stop('next');
        return runHand(channel, table, tableMessage).then(resolve);
      }

      if (interaction.customId.startsWith('poker_tbl_leave_')) {
        await interaction.deferUpdate().catch(() => {});
        const player = table.getPlayer(interaction.user.id);
        PokerTableManager.removePlayerFromTable(interaction.user.id);

        if (table.getTotalPlayers() === 0) {
          PokerTableManager.closeTable(table.tableId);
          collector.stop('empty');
          await tableMessage
            .edit({
              embeds: [
                new EmbedBuilder()
                  .setColor(COLOR.end)
                  .setTitle('♠ Poker Table · closed')
                  .setDescription('Everybody left. Open a new table with `!poker create`.'),
              ],
              components: [],
            })
            .catch(() => {});
          return resolve();
        }

        if (table.getTotalPlayers() < 2) {
          collector.stop('empty');
          await tableMessage
            .edit({
              embeds: [
                new EmbedBuilder()
                  .setColor(COLOR.end)
                  .setTitle('♠ Poker Table · closed')
                  .setDescription('Not enough players left to deal another hand.'),
              ],
              components: [],
            })
            .catch(() => {});
          return endSession(table, tableMessage, { keepMessage: true }).then(resolve);
        }

        // Still enough players: keep the next-hand buttons alive.
        await tableMessage
          .edit({
            embeds: [
              nextHandEmbed(table, `${player ? player.username : 'A player'} left the table.`),
            ],
            components: [nextHandButtons(table)],
          })
          .catch(() => {});

        if (player) {
          await interaction
            .followUp({
              content: `🚪 You left with **${formatChips(player.chips)}** chips.`,
              flags: MessageFlags.Ephemeral,
            })
            .catch(() => {});
        }
      }
    });

    collector.on('end', (_collected, reason) => {
      if (next || reason === 'next') return;
      if (reason === 'empty') return;
      PokerTableManager.closeTable(table.tableId);
      tableMessage.edit({ components: [] }).catch(() => {});
      resolve();
    });
  });
}

async function endSession(table, tableMessage, options = {}) {
  PokerTableManager.closeTable(table.tableId);
  if (!options.keepMessage && tableMessage) {
    await tableMessage.edit({ components: [] }).catch(() => {});
  }
}

// ────────────────────────────────────────────
// Rendering
// ────────────────────────────────────────────

function gameState(table, options = {}) {
  const winnerIds = options.winnerIds || new Set();
  const revealAll = !!options.revealAll;
  const turnUserId = options.turnUserId || null;

  return {
    maxSeats: table.maxSeats,
    phaseLabel: options.phaseLabel || PHASE_LABEL[table.gamePhase] || table.gamePhase,
    handNumber: table.handNumber,
    showCards: true,
    showBets: options.showBets !== false,
    showPot: true,
    smallBlind: table.smallBlind,
    bigBlind: table.bigBlind,
    pot: options.pot === undefined ? table.pot : options.pot,
    community: table.community,
    note: options.note || '',
    players: table.getAllPlayers().map((player) => ({
      seatIndex: player.seatIndex,
      username: player.username,
      avatarUrl: player.avatarUrl,
      chips: player.chips,
      bet: player.bet,
      folded: player.folded,
      allIn: player.allIn,
      isButton: player.isButton,
      hole: player.hole,
      reveal: revealAll,
      isTurn: player.userId === turnUserId,
      winner: winnerIds.has(player.userId),
    })),
  };
}

async function renderTableState(tableMessage, table, options = {}) {
  const state = gameState(table, options);
  const file = await pokerTableAttachment(state, 'poker-table.png');
  const embed = buildGameEmbed(table, options);
  const payload = { embeds: [embed], components: normalizeComponents(options.components) };

  if (file) {
    embed.setImage('attachment://poker-table.png');
    payload.files = [file];
  }

  await tableMessage.edit(payload).catch(warnEditFailure);
}

/**
 * Builders may return a single row or an array of rows, and one accidental
 * nested array makes Discord reject the whole edit (components[0]: expected
 * object) — which meant no buttons and a silent timeout. Flatten and validate
 * here so a bad payload can never reach the API.
 */
let editFailureLogged = false;

function warnEditFailure(error) {
  // A rejected edit used to fail silently — the table froze with no buttons.
  if (editFailureLogged) return;
  editFailureLogged = true;
  console.warn(`[poker] table edit failed: ${error.message}`);
}

function normalizeComponents(components) {
  const rows = [];
  for (const entry of components || []) {
    if (Array.isArray(entry)) rows.push(...entry);
    else if (entry) rows.push(entry);
  }
  return rows.filter((row) => row instanceof ActionRowBuilder);
}

function buildGameEmbed(table, options = {}) {
  const turnPlayer = options.turnUserId ? table.getPlayer(options.turnUserId) : null;
  const stacks = table
    .getAllPlayers()
    .map((player) => {
      const marker = player.folded ? '❌' : player.allIn ? '💥' : '•';
      const bet = player.bet > 0 ? ` · bet ${formatChips(player.bet)}` : '';
      return `${marker} **${player.username}** ${formatChips(player.chips)}${bet}`;
    })
    .join('\n');

  const description = [options.note || `Phase: **${PHASE_LABEL[table.gamePhase]}**`];
  if (table.lastActionText) description.push(table.lastActionText);

  const embed = new EmbedBuilder()
    .setColor(turnPlayer ? COLOR.turn : COLOR.table)
    .setTitle(`♠ Texas Hold’em · ${options.phaseLabel || PHASE_LABEL[table.gamePhase]}`)
    .setDescription(description.join('\n'))
    .addFields(
      { name: 'Pot', value: formatChips(table.pot), inline: true },
      { name: 'Current bet', value: formatChips(table.currentBet), inline: true },
      { name: 'Hand', value: `#${table.handNumber}`, inline: true },
      { name: 'Stacks', value: stacks || '—', inline: false }
    )
    .setFooter({
      text: `Blinds ${table.smallBlind}/${table.bigBlind} · chips only — no coins · ${table.getTotalPlayers()}/${table.maxSeats} players`,
    });

  return embed;
}

async function sendHandEphemeral(interaction, table) {
  const player = table.getPlayer(interaction.user.id);
  if (!player) {
    return interaction.reply({
      content: '❌ You are not seated at this table.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const payload = buildHandPayload(player);
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

function buildHandPayload(player) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.turn)
    .setTitle('🃏 Your hole cards')
    .setDescription(
      `**${formatCards(player.hole)}**\n` +
        `Stack **${formatChips(player.chips)}** · bet **${formatChips(player.bet)}**\n` +
        positionLabel(player)
    )
    .setFooter({ text: 'Only you can see this.' });

  const file = pokerHandAttachment(player.hole, player.username, 'poker-hand.png', {
    useAssetImages: true,
  });
  const payload = { embeds: [embed] };
  if (file) {
    embed.setImage('attachment://poker-hand.png');
    payload.files = [file];
  }
  return payload;
}

async function dealHoleCards(guild, table) {
  for (const player of table.getAllPlayers()) {
    const member = await guild.members.fetch(player.userId).catch(() => null);
    if (!member) continue;

    const embed = new EmbedBuilder()
      .setColor(COLOR.turn)
      .setTitle('🃏 Your hole cards')
      .setDescription(
        `**${formatCards(player.hole)}**\nStack **${formatChips(player.chips)}** · ${positionLabel(
          player
        )}`
      )
      .setFooter({ text: 'Keep these private — use “View my cards” at the table any time.' });

    const file = pokerHandAttachment(player.hole, player.username, 'poker-hand.png', {
      useAssetImages: true,
    });
    const payload = { embeds: [embed] };
    if (file) {
      embed.setImage('attachment://poker-hand.png');
      payload.files = [file];
    }

    await member.send(payload).catch(() => {});
  }
}

// ────────────────────────────────────────────
// Status, leave, stats
// ────────────────────────────────────────────

async function showStatus(message) {
  const table =
    PokerTableManager.getUserTable(message.author.id) ||
    PokerTableManager.getRunningTable(message.guild.id, message.channel.id);

  if (!table) return message.reply('❌ No poker table here. Open one with `!poker create`.');

  if (!table.gameStarted) {
    return message.reply(await buildLobbyPayload(table, { components: false }));
  }

  const file = await pokerTableAttachment(
    gameState(table, {
      revealAll: true,
      winnerIds,
      showBets: false,
      pot: totalWon,
      note: `🏆 ${winnerNames} wins ${formatChips(totalWon)} chips`,
    }),
    'poker-table.png'
  );
  const embed = buildGameEmbed(table, { note: `Phase: **${PHASE_LABEL[table.gamePhase]}**` });
  const payload = { embeds: [embed] };
  if (file) {
    embed.setImage('attachment://poker-table.png');
    payload.files = [file];
  }
  return message.reply(payload);
}

async function showMyCards(message) {
  const table = PokerTableManager.getUserTable(message.author.id);
  if (!table) return message.reply('❌ You are not at a table.');
  const player = table.getPlayer(message.author.id);
  if (!player || player.hole.length === 0) {
    return message.reply('❌ You have no cards yet — the hand has not been dealt.');
  }

  await message.author.send(buildHandPayload(player)).catch(() => {});
  return message.reply('🃏 Sent your hole cards in a DM.');
}

async function leaveTable(message) {
  const table = PokerTableManager.getUserTable(message.author.id);
  if (!table) return message.reply('❌ You are not at a table.');

  if (table.gameStarted) {
    return message.reply('❌ You cannot leave in the middle of a hand — wait for the next hand.');
  }

  const player = table.getPlayer(message.author.id);
  const wasHost = table.hostId === message.author.id;
  PokerTableManager.removePlayerFromTable(message.author.id);

  if (table.getTotalPlayers() === 0) {
    PokerTableManager.closeTable(table.tableId);
    return message.reply(
      `🚪 You left the table${player ? ` with ${formatChips(player.chips)} chips` : ''}. It is now closed.`
    );
  }

  await refreshLobbyMessage(message.channel, table);
  return message.reply(
    `🚪 You left the table${player ? ` with ${formatChips(player.chips)} chips` : ''}.` +
      (wasHost ? ' Host moved to another player.' : '')
  );
}

async function closeTable(message) {
  const table = PokerTableManager.getUserTable(message.author.id);
  if (!table) return message.reply('❌ You are not at a table.');
  if (table.hostId !== message.author.id) {
    return message.reply('❌ Only the host can close the table.');
  }

  const tableMessage = table.messageId
    ? await message.channel.messages.fetch(table.messageId).catch(() => null)
    : null;

  PokerTableManager.closeTable(table.tableId);
  if (tableMessage) {
    await tableMessage
      .edit({
        embeds: [
          new EmbedBuilder()
            .setColor(COLOR.end)
            .setTitle('♠ Poker Table · closed')
            .setDescription('The host closed the table. Open a new one with `!poker create`.'),
        ],
        components: [],
      })
      .catch(() => {});
  }

  return message.reply('🛑 Table closed.');
}

async function pokerStats(message, _args) {
  const mentioned = message.mentions.users.first();
  const target = mentioned || message.author;
  const stats = gameStatsManager.getStats(target.id);

  if (!stats || !stats.poker) {
    return message.reply('❌ No poker stats for that player yet.');
  }

  const poker = stats.poker;
  const total = poker.wins + poker.losses + poker.ties;
  const winRate = total > 0 ? ((poker.wins / total) * 100).toFixed(1) : '0.0';

  const embed = new EmbedBuilder()
    .setColor(COLOR.table)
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

  return message.reply({ embeds: [embed] });
}

async function pokerLeaderboard(message) {
  const allStats = gameStatsManager.getAllStats();
  const board = Object.entries(allStats || {})
    .filter(([, stats]) => stats.poker)
    .map(([userId, stats]) => {
      const poker = stats.poker;
      const total = poker.wins + poker.losses + poker.ties;
      return { userId, wins: poker.wins, total };
    })
    .filter((entry) => entry.total > 0)
    .sort((a, b) => b.wins - a.wins || b.wins / b.total - a.wins / a.total)
    .slice(0, 10);

  if (board.length === 0) return message.reply('❌ No poker hands recorded yet.');

  const medals = ['🥇', '🥈', '🥉'];
  const lines = board.map((entry, index) => {
    const medal = medals[index] || `**${index + 1}.**`;
    const winRate = ((entry.wins / entry.total) * 100).toFixed(1);
    return `${medal} <@${entry.userId}> — ${entry.wins}W · ${winRate}% (${entry.total} hands)`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR.win)
    .setTitle('🏆 Poker leaderboard')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Top 10 by hands won' });

  return message.reply({ embeds: [embed] });
}

// ────────────────────────────────────────────
// Small helpers
// ────────────────────────────────────────────

function formatChips(amount) {
  return (Number(amount) || 0).toLocaleString('en-US');
}

function displayName(member, user) {
  return member?.displayName || user?.username || 'Player';
}

function avatarUrlOf(member, user) {
  const target = member || user;
  if (!target || typeof target.displayAvatarURL !== 'function') return null;
  return target.displayAvatarURL({ extension: 'png', size: 128 });
}

function positionLabel(player) {
  if (player.isButton) return '🔘 Button';
  if (player.isSmallBlind) return '🟡 Small blind';
  if (player.isBigBlind) return '🔵 Big blind';
  return 'Seat ' + (player.seatIndex + 1);
}

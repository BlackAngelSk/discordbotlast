const {
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');
const {
  getHumbleBundles,
  buildDigestPayloads,
  BUNDLE_TYPES,
  TYPE_LABELS,
} = require('../../utils/bundles/humbleBundle');
const humbleBundleAlerts = require('../../utils/bundles/humbleBundleAlerts');

const TYPE_CHOICES = [
  { name: 'Games', value: 'games' },
  { name: 'Books & comics', value: 'books' },
  { name: 'Software', value: 'software' },
  { name: 'All types', value: 'all' },
];

function resolveTypes(value) {
  return value === 'all' ? [...BUNDLE_TYPES] : [value || 'games'];
}

function typeLabel(types) {
  return types.length === BUNDLE_TYPES.length
    ? 'All types'
    : types.map((type) => TYPE_LABELS[type] || type).join(' + ');
}

function canManage(interaction) {
  return Boolean(
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  );
}

async function replyError(interaction, message) {
  const content = `❌ ${message}`;
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({ content });
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

async function handleBrowse(interaction) {
  const type = interaction.options.getString('type') || 'games';
  const types = resolveTypes(type);
  const refresh = interaction.options.getBoolean('refresh') || false;
  const force = refresh || canManage(interaction);

  await interaction.deferReply();

  let result;
  try {
    result = await getHumbleBundles({ types, force });
  } catch (error) {
    return interaction.editReply(`❌ Could not load Humble Bundles: ${error.message || error}`);
  }

  const payloads = buildDigestPayloads(result.bundles, {
    types,
    fetchedAt: result.fetchedAt,
    title: 'Humble Bundles',
    note: force ? 'refreshed now' : 'cached 30 min',
  });

  if (result.failed?.length > 0) {
    payloads[0].content += `\n⚠️ Unavailable: ${result.failed
      .slice(0, 3)
      .map((entry) => String(entry).slice(0, 90))
      .join(' · ')}`;
  }

  await interaction.editReply(payloads[0]);
  for (const payload of payloads.slice(1)) {
    await interaction.followUp(payload).catch(() => {});
  }
}

async function handleAlerts(interaction) {
  if (!canManage(interaction)) {
    return replyError(
      interaction,
      'You need **Manage Server** permission to configure bundle alerts.'
    );
  }

  const channel = interaction.options.getChannel('channel');
  if (!channel || !channel.isTextBased()) {
    return replyError(interaction, 'Pick a text channel for the Humble Bundle digest.');
  }

  const types = resolveTypes(interaction.options.getString('type') || 'all');
  const daily = interaction.options.getBoolean('daily');
  const hour = interaction.options.getInteger('hour');

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let result;
  try {
    result = await humbleBundleAlerts.enable(interaction.guildId, channel.id, {
      types,
      dailyEnabled: daily === null ? true : daily,
      dailyHour: hour === null ? undefined : hour,
    });
  } catch (error) {
    return interaction.editReply(`❌ Could not enable bundle alerts: ${error.message || error}`);
  }

  const config = result.config;
  const embed = new EmbedBuilder()
    .setColor(0x2ea043)
    .setTitle('✅ Humble Bundle alerts enabled')
    .setDescription(
      [
        `New bundles are posted in <#${channel.id}>.`,
        "The daily digest is edited in place with current bundle prices and each game's MSRP.",
        'Needs **Send Messages**; **Manage Messages** is only needed to remove ended-bundle notices.',
      ].join('\n')
    )
    .addFields(
      { name: 'Channel', value: `<#${channel.id}>`, inline: true },
      { name: 'Types', value: typeLabel(config.types), inline: true },
      {
        name: 'Daily update',
        value: config.dailyEnabled
          ? `✅ ${String(config.dailyHour).padStart(2, '0')}:00 (bot local time)`
          : '❌ Off',
        inline: true,
      },
      { name: 'Seeded now', value: `${result.seeded} bundle(s)`, inline: true }
    )
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

async function handleStatus(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const status = humbleBundleAlerts.getStatus(interaction.guildId);
  if (!status) {
    return interaction.editReply(
      '📡 No bundle alerts configured here. Use `/humblebundle alerts channel:#deals`.'
    );
  }

  const unix = (value) =>
    value ? `<t:${Math.floor(new Date(value).getTime() / 1000)}:R>` : 'never';

  const embed = new EmbedBuilder()
    .setColor(status.enabled ? 0x2ea043 : 0xfee75c)
    .setTitle('📡 Humble Bundle alerts')
    .addFields(
      { name: 'Channel', value: `<#${status.channelId}>`, inline: true },
      { name: 'Status', value: status.enabled ? 'Enabled' : 'Paused', inline: true },
      { name: 'Types', value: typeLabel(status.types), inline: true },
      { name: 'Tracked', value: `${status.tracked} bundle(s)`, inline: true },
      {
        name: 'Daily update',
        value: status.dailyEnabled
          ? `✅ ${String(status.dailyHour).padStart(2, '0')}:00 · ${status.digestMessages} message(s)`
          : '❌ Off',
        inline: true,
      },
      { name: 'Last checked', value: unix(status.lastCheckedAt), inline: true },
      { name: 'Last digest', value: unix(status.lastDigestAt), inline: true },
      { name: 'Next bundle ends', value: unix(status.nextEndAt), inline: true }
    )
    .setFooter({ text: 'New bundles: every 30 min · daily digest: once per day' })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

async function handleOff(interaction) {
  if (!canManage(interaction)) {
    return replyError(
      interaction,
      'You need **Manage Server** permission to change bundle alerts.'
    );
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const disabled = await humbleBundleAlerts.disable(interaction.guildId);
  if (!disabled) return interaction.editReply('📡 Bundle alerts were not configured here.');

  return interaction.editReply('🛑 Humble Bundle alerts are now paused for this server.');
}

async function handleDigest(interaction) {
  if (!canManage(interaction)) {
    return replyError(interaction, 'You need **Manage Server** permission to update the digest.');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const result = await humbleBundleAlerts.postDigestNow(interaction.guildId);
    const status = humbleBundleAlerts.getStatus(interaction.guildId);
    return interaction.editReply(
      `✅ Updated **${result.messages}** digest message(s) with **${result.bundles}** bundle(s) in <#${status.channelId}>.`
    );
  } catch (error) {
    return interaction.editReply(`❌ Could not update the digest: ${error.message || error}`);
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('humblebundle')
    .setDescription('Browse Humble Bundles with prices, or configure the daily channel digest')
    .addSubcommand((sub) =>
      sub
        .setName('browse')
        .setDescription("Show active Humble Bundles with tier prices and each game's MSRP")
        .addStringOption((option) =>
          option
            .setName('type')
            .setDescription('Which bundles to show')
            .addChoices(...TYPE_CHOICES)
        )
        .addBooleanOption((option) =>
          option.setName('refresh').setDescription('Bypass the 30-minute cache')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('alerts')
        .setDescription('Post new bundles and a daily price digest in a channel')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel for bundle alerts and the daily digest')
            .setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('type')
            .setDescription('Bundle types to watch (default: all)')
            .addChoices(...TYPE_CHOICES)
        )
        .addBooleanOption((option) =>
          option.setName('daily').setDescription('Enable the daily price digest (default: true)')
        )
        .addIntegerOption((option) =>
          option
            .setName('hour')
            .setDescription('Daily update hour, 0-23, bot local time (default: 9)')
            .setMinValue(0)
            .setMaxValue(23)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('status').setDescription('Show the bundle alert channel and daily digest state')
    )
    .addSubcommand((sub) =>
      sub.setName('off').setDescription('Pause bundle alerts and the daily digest')
    )
    .addSubcommand((sub) =>
      sub.setName('digest').setDescription('Create or update the daily digest now (Manage Server)')
    ),

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'browse') return handleBrowse(interaction);
    if (subcommand === 'alerts') return handleAlerts(interaction);
    if (subcommand === 'status') return handleStatus(interaction);
    if (subcommand === 'off') return handleOff(interaction);
    if (subcommand === 'digest') return handleDigest(interaction);

    return replyError(interaction, 'Unknown Humble Bundle subcommand.');
  },
};

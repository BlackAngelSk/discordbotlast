const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { EmbedBuilder, ChannelType } = require('discord.js');
const settingsManager = require('../core/settingsManager');

const LOGGING_SETTINGS_FILE = path.join(__dirname, '../../data/logging.json');

// Load logging settings
async function loadLoggingSettings() {
  try {
    if (fsSync.existsSync(LOGGING_SETTINGS_FILE)) {
      const data = await fs.readFile(LOGGING_SETTINGS_FILE, 'utf8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Error loading logging settings:', error);
  }
  return {};
}

// Save logging settings
async function saveLoggingSettings(data) {
  try {
    const dir = path.dirname(LOGGING_SETTINGS_FILE);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(LOGGING_SETTINGS_FILE, JSON.stringify(data, null, 2));
  } catch (error) {
    console.error('Error saving logging settings:', error);
  }
}

// Set logging channel
async function setLoggingChannel(guildId, channelId) {
  const settings = await loadLoggingSettings();

  if (!settings[guildId]) {
    settings[guildId] = {};
  }

  settings[guildId].loggingChannel = channelId;
  await saveLoggingSettings(settings);
}

// Get logging channel
async function getLoggingChannel(guildId) {
  const settings = await loadLoggingSettings();
  return settings[guildId]?.loggingChannel || null;
}

// Synchronous variant for read-only renderers (the settings panel formats values
// synchronously; a Promise there rendered as "{}").
function getLoggingChannelSync(guildId) {
  try {
    if (!fsSync.existsSync(LOGGING_SETTINGS_FILE)) return null;
    const data = JSON.parse(fsSync.readFileSync(LOGGING_SETTINGS_FILE, 'utf8'));
    return data[guildId]?.loggingChannel || null;
  } catch {
    return null;
  }
}

// Send log to channel
async function sendLog(guildId, embed, client) {
  try {
    // The dashboard's Logging toggle used to persist a key nothing read.
    if (settingsManager.get(guildId).loggingEnabled === false) return;

    const channelId = await getLoggingChannel(guildId);

    if (!channelId) {
      console.log(`[LOGGING] No logging channel set for guild ${guildId}`);
      return;
    }

    const channel = await client.channels.fetch(channelId).catch(() => null);

    if (!channel || !channel.isTextBased()) {
      console.log(`[LOGGING] Logging channel not found or not text-based for guild ${guildId}`);
      return;
    }

    await channel.send({ embeds: [embed] });
  } catch (error) {
    console.error(`[LOGGING] Error sending log:`, error);
  }
}

// Message delete log
function logMessageDelete(message, client) {
  const author = message.author;
  const embed = new EmbedBuilder()
    .setColor(0xed4245) // Red
    .setTitle('📤 Message Deleted')
    .setDescription(`A message was deleted in ${message.channel}`)
    .addFields(
      {
        name: 'Author',
        value: author ? `${author.tag} (${author.id})` : 'Unknown (message not cached)',
        inline: true,
      },
      { name: 'Channel', value: `${message.channel?.name ?? 'unknown'}`, inline: true },
      {
        name: 'Content',
        value: (message.content || '').substring(0, 1024) || '*No content (embed/file)*',
        inline: false,
      }
    )
    .setFooter({ text: `Message ID: ${message.id}` })
    .setTimestamp(message.createdTimestamp);

  if (author?.displayAvatarURL) embed.setThumbnail(author.displayAvatarURL({ dynamic: true }));
  sendLog(message.guildId, embed, client);
}

// Message edit log
function logMessageEdit(oldMessage, newMessage, client) {
  const author = newMessage.author;
  const embed = new EmbedBuilder()
    .setColor(0xfaa61a) // Yellow/Orange
    .setTitle('✏️ Message Edited')
    .setDescription(`A message was edited in ${newMessage.channel}`)
    .addFields(
      {
        name: 'Author',
        value: author ? `${author.tag} (${author.id})` : 'Unknown (message not cached)',
        inline: true,
      },
      { name: 'Channel', value: `${newMessage.channel?.name ?? 'unknown'}`, inline: true },
      {
        name: 'Before',
        value: (oldMessage.content || '').substring(0, 512) || '*No content*',
        inline: false,
      },
      {
        name: 'After',
        value: (newMessage.content || '').substring(0, 512) || '*No content*',
        inline: false,
      }
    )
    .setFooter({ text: `Message ID: ${newMessage.id}` })
    .setTimestamp();

  if (author?.displayAvatarURL) embed.setThumbnail(author.displayAvatarURL({ dynamic: true }));
  sendLog(newMessage.guildId, embed, client);
}

// Member join log
function logMemberJoin(member, inviter = null, client) {
  const embed = new EmbedBuilder()
    .setColor(0x57f287) // Green
    .setTitle('📥 Member Joined')
    .setDescription(`${member.user.tag} joined the server`)
    .addFields(
      { name: 'Member', value: `${member} (${member.id})`, inline: true },
      {
        name: 'Account Age',
        value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`,
        inline: true,
      },
      { name: 'Member Count', value: `${member.guild.memberCount}`, inline: true }
    )
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .setFooter({ text: `User ID: ${member.id}` })
    .setTimestamp();

  if (inviter) {
    embed.addFields({
      name: 'Invited By',
      value: `${inviter.tag} (${inviter.id})`,
      inline: true,
    });
  }

  sendLog(member.guild.id, embed, client);
}

// Member leave log
function logMemberLeave(member, client) {
  const embed = new EmbedBuilder()
    .setColor(0xed4245) // Red
    .setTitle('📤 Member Left')
    .setDescription(`${member.user.tag} left the server`)
    .addFields(
      { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
      { name: 'Member Count', value: `${member.guild.memberCount}`, inline: true },
      {
        name: 'Roles',
        value: member.roles.cache.map((r) => r.name).join(', ') || 'None',
        inline: false,
      }
    )
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .setFooter({ text: `User ID: ${member.id}` })
    .setTimestamp();

  sendLog(member.guild.id, embed, client);
}

// Role add/remove log
function logRoleUpdate(member, role, added = true, client) {
  const embed = new EmbedBuilder()
    .setColor(added ? 0x5865f2 : 0xed4245) // Blue if added, Red if removed
    .setTitle(added ? '⭐ Role Added' : '✖️ Role Removed')
    .setDescription(`${member.user.tag} role was ${added ? 'added' : 'removed'}`)
    .addFields(
      { name: 'Member', value: `${member} (${member.id})`, inline: true },
      { name: 'Role', value: `${role} (${role.id})`, inline: true }
    )
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .setFooter({ text: `User ID: ${member.id}` })
    .setTimestamp();

  sendLog(member.guild.id, embed, client);
}

// Channel create log
function logChannelCreate(channel, client) {
  const embed = new EmbedBuilder()
    .setColor(0x57f287) // Green
    .setTitle('➕ Channel Created')
    .setDescription(`A new channel was created`)
    .addFields(
      { name: 'Channel', value: `${channel} (${channel.id})`, inline: true },
      { name: 'Type', value: getChannelType(channel.type), inline: true }
    )
    .setFooter({ text: `Channel ID: ${channel.id}` })
    .setTimestamp();

  sendLog(channel.guildId, embed, client);
}

// Channel delete log
function logChannelDelete(channel, client) {
  const embed = new EmbedBuilder()
    .setColor(0xed4245) // Red
    .setTitle('➖ Channel Deleted')
    .setDescription(`A channel was deleted`)
    .addFields(
      { name: 'Channel Name', value: channel.name, inline: true },
      { name: 'Type', value: getChannelType(channel.type), inline: true }
    )
    .setFooter({ text: `Channel ID: ${channel.id}` })
    .setTimestamp();

  sendLog(channel.guildId, embed, client);
}

// Helper: Get channel type name
function getChannelType(type) {
  const types = {
    [ChannelType.GuildText]: '💬 Text',
    [ChannelType.DM]: 'DM',
    [ChannelType.GuildVoice]: '🔊 Voice',
    [ChannelType.GroupDM]: 'Group DM',
    [ChannelType.GuildCategory]: '📂 Category',
    [ChannelType.GuildAnnouncement]: '📣 Announcement',
    [ChannelType.AnnouncementThread]: '📌 Thread',
    [ChannelType.PublicThread]: '📌 Public Thread',
    [ChannelType.PrivateThread]: '🔒 Private Thread',
    [ChannelType.GuildStageVoice]: '🎙️ Stage',
    [ChannelType.GuildForum]: '💭 Forum',
  };

  return types[type] || 'Unknown';
}

module.exports = {
  setLoggingChannel,
  getLoggingChannel,
  getLoggingChannelSync,
  sendLog,
  logMessageDelete,
  logMessageEdit,
  logMemberJoin,
  logMemberLeave,
  logRoleUpdate,
  logChannelCreate,
  logChannelDelete,
  loadLoggingSettings,
  saveLoggingSettings,
};

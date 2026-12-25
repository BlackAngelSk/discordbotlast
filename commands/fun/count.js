const fs = require('fs');
const path = require('path');

// Overridable so tests can point the state at a scratch file.
const COUNTING_DATA_FILE =
  process.env.COUNTING_DATA_FILE || path.join(__dirname, '../../data/countingGames.json');

// How many channel messages to scan when checking whether the stored state is stale.
const HISTORY_RECOVERY_LIMIT = 25;

function loadCountingData() {
  try {
    if (!fs.existsSync(COUNTING_DATA_FILE)) {
      return new Map();
    }

    const raw = fs.readFileSync(COUNTING_DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    const map = new Map();

    for (const [key, value] of Object.entries(parsed)) {
      map.set(key, {
        currentNumber: value.currentNumber || 0,
        lastUserId: value.lastUserId || null,
        lastUsername: value.lastUsername || null,
        players: new Set(Array.isArray(value.players) ? value.players : []),
        startTime: value.startTime || Date.now(),
        gameActive: true,
      });
    }

    return map;
  } catch (error) {
    return new Map();
  }
}

function saveCountingData(countingData) {
  try {
    const payload = {};

    for (const [key, state] of countingData.entries()) {
      payload[key] = {
        currentNumber: state.currentNumber,
        lastUserId: state.lastUserId,
        lastUsername: state.lastUsername,
        players: Array.from(state.players || []),
        startTime: state.startTime,
      };
    }

    fs.writeFileSync(COUNTING_DATA_FILE, JSON.stringify(payload, null, 2));
  } catch (error) {
    console.error(
      '[count] Failed to save counting data:',
      error.message,
      '| path:',
      COUNTING_DATA_FILE
    );
  }
}

const countingData = loadCountingData();
console.log(
  `[count] Loaded ${countingData.size} active game(s) from disk. File: ${COUNTING_DATA_FILE}`
);

function formatDuration(startTime) {
  return `${Math.floor((Date.now() - startTime) / 1000)}s`;
}

function buildGameOverEmbed(title, description, gameState, extraFields = []) {
  return {
    color: 0xff0000,
    title,
    description,
    fields: [
      ...extraFields,
      {
        name: 'Final Count',
        value: `${gameState.currentNumber}`,
        inline: true,
      },
      {
        name: 'Duration',
        value: formatDuration(gameState.startTime),
        inline: true,
      },
      {
        name: 'Players Participated',
        value: `${gameState.players.size}`,
        inline: true,
      },
    ],
  };
}

function resetGameState(gameState) {
  gameState.currentNumber = 0;
  gameState.lastUserId = null;
  gameState.lastUsername = null;
  gameState.players.clear();
  gameState.startTime = Date.now();
}

async function endGameWithEmbed(message, gameState, title, description, extraFields = []) {
  const embed = buildGameOverEmbed(title, description, gameState, extraFields);

  resetGameState(gameState);
  saveCountingData(countingData);

  try {
    await message.reply({ embeds: [embed] });
  } catch (error) {
    // Ignore send errors if channel permissions changed mid-game
  }
}

async function bootstrapFromHistory(message) {
  if (!message?.channel?.messages?.fetch) {
    return null;
  }

  try {
    const recentMessages = await message.channel.messages.fetch({ limit: 15 });
    const numericHistory = Array.from(recentMessages.values())
      .filter((entry) => entry.id !== message.id)
      .filter((entry) => !entry.author?.bot)
      .filter((entry) => /^\d+$/.test(String(entry.content || '').trim()))
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    if (numericHistory.length < 1) {
      return null;
    }

    const key = `${message.guildId}_${message.channelId}`;
    const lastMessage = numericHistory[numericHistory.length - 1];
    const lastNumber = Number.parseInt(String(lastMessage.content).trim(), 10);

    if (!Number.isSafeInteger(lastNumber)) {
      return null;
    }

    const players = new Set(numericHistory.map((entry) => entry.author.id));

    countingData.set(key, {
      currentNumber: lastNumber,
      lastUserId: lastMessage.author.id,
      lastUsername: lastMessage.author.username,
      players,
      startTime: numericHistory[0].createdTimestamp || Date.now(),
      gameActive: true,
    });

    console.log(`[count] Bootstrapped count game from channel history in ${key} at ${lastNumber}`);
    saveCountingData(countingData);
    return countingData.get(key);
  } catch (error) {
    console.error('[count] Failed to bootstrap game from history:', error.message);
    return null;
  }
}

/**
 * Reads the numeric messages before `message` and walks back the unbroken run
 * that ends with the newest one.
 *
 * The channel is the source of truth for the count; the JSON state is only a
 * cache of it. When the cache lags behind (a stale file restored over a live
 * game, a second instance writing its own state, a save that never landed), the
 * channel shows the run the players actually counted.
 *
 * @returns {Promise<Array<{number: number, authorId: string, authorUsername: string, timestamp: number}> | null>}
 */
async function readChannelRun(message, limit = HISTORY_RECOVERY_LIMIT) {
  if (!message?.channel?.messages?.fetch) {
    return null;
  }

  try {
    const fetched = await message.channel.messages.fetch({ limit, before: message.id });
    const numeric = Array.from(fetched.values())
      .filter((entry) => entry.id !== message.id)
      .filter((entry) => !entry.author?.bot)
      .filter((entry) => /^\d+$/.test(String(entry.content || '').trim()))
      .map((entry) => ({
        number: Number.parseInt(String(entry.content).trim(), 10),
        authorId: entry.author.id,
        authorUsername: entry.author.username,
        timestamp: entry.createdTimestamp || Date.parse(entry.created_at) || 0,
      }))
      .filter((entry) => Number.isSafeInteger(entry.number))
      .sort((a, b) => a.timestamp - b.timestamp);

    if (numeric.length === 0) {
      return null;
    }

    const run = [numeric[numeric.length - 1]];
    for (let i = numeric.length - 2; i >= 0; i -= 1) {
      if (numeric[i].number === run[0].number - 1) run.unshift(numeric[i]);
      else break;
    }

    return run;
  } catch (error) {
    console.error('[count] Failed to read channel history:', error.message);
    return null;
  }
}

/**
 * Decides whether a "wrong" number is actually the stored state being stale.
 *
 * Only recovers when the channel's run is strictly ahead of the stored count and
 * this message continues it (`userNumber === lastChannelNumber + 1`). A real jump
 * (94 → 96), a duplicate, or anything posted while the channel sits at or behind
 * the stored count still ends the game.
 *
 * @returns {Promise<'accept' | 'invalid-turn' | null>}
 */
async function recoverStaleState(message, gameState, userNumber) {
  const run = await readChannelRun(message);
  if (!run) return null;

  const last = run[run.length - 1];

  if (last.number !== userNumber - 1) return null;
  if (last.number <= gameState.currentNumber) return null;

  // The channel says the same player posted the previous number.
  if (last.authorId === message.author.id) return 'invalid-turn';

  for (const entry of run) {
    gameState.players.add(entry.authorId);
  }
  return 'accept';
}

function acceptNumber(message, gameState, userNumber) {
  gameState.currentNumber = userNumber;
  gameState.lastUserId = message.author.id;
  gameState.lastUsername = message.author.username;
  gameState.players.add(message.author.id);
  saveCountingData(countingData);
}

async function handleMessage(message) {
  if (!message || !message.guildId || !message.channelId || message.author.bot) {
    return;
  }

  const key = `${message.guildId}_${message.channelId}`;
  let gameState = countingData.get(key);

  if ((!gameState || !gameState.gameActive) && /^\d+$/.test(String(message.content || '').trim())) {
    gameState = await bootstrapFromHistory(message);
  }

  if (!gameState || !gameState.gameActive) {
    return;
  }

  const userMessage = String(message.content || '').trim();
  const expectedNumber = gameState.currentNumber + 1;

  if (!/^\d+$/.test(userMessage)) {
    return;
  }

  const userNumber = Number.parseInt(userMessage, 10);
  if (!Number.isSafeInteger(userNumber)) {
    return;
  }

  if (userNumber !== expectedNumber) {
    const recovery = await recoverStaleState(message, gameState, userNumber);

    if (recovery === 'accept') {
      acceptNumber(message, gameState, userNumber);
      console.log(
        `[count] Resynced ${key} from channel history: expected ${expectedNumber}, accepted ${userNumber}`
      );

      try {
        await message.react('✅');
      } catch (error) {
        // Ignore reaction errors
      }
      return;
    }

    if (recovery === 'invalid-turn') {
      await endGameWithEmbed(
        message,
        gameState,
        '❌ Invalid Turn - Game Reset!',
        `**${message.author.username}** counted twice in a row. Start again from **1**.`
      );
      return;
    }

    await endGameWithEmbed(
      message,
      gameState,
      '❌ Wrong Number - Game Reset!',
      `**${message.author.username}** broke the sequence. Start again from **1**.`,
      [
        {
          name: 'Expected Number',
          value: `${expectedNumber}`,
          inline: true,
        },
        {
          name: 'Got',
          value: `${userNumber}`,
          inline: true,
        },
      ]
    );
    return;
  }

  if (gameState.lastUserId === message.author.id) {
    await endGameWithEmbed(
      message,
      gameState,
      '❌ Invalid Turn - Game Reset!',
      `**${message.author.username}** counted twice in a row. Start again from **1**.`
    );
    return;
  }

  acceptNumber(message, gameState, userNumber);

  try {
    await message.react('✅');
  } catch (error) {
    // Ignore reaction errors
  }
}

/**
 * Starts (or returns) the game for a channel. Shared by the `count` prefix
 * command and `/count`, so both drive the same state — a slash-started game used
 * to live in its own in-memory Map with its own collector and drifted from the
 * one the message handler reads and saves.
 *
 * @param {string} guildId
 * @param {string} channelId
 */
async function startGame(guildId, channelId) {
  const key = `${guildId}_${channelId}`;
  const existing = countingData.get(key);

  if (existing && existing.gameActive) {
    return { created: false, gameState: existing };
  }

  const gameState = {
    currentNumber: 0,
    lastUserId: null,
    lastUsername: null,
    players: new Set(),
    startTime: Date.now(),
    gameActive: true,
  };

  countingData.set(key, gameState);
  saveCountingData(countingData);
  console.log(`[count] Started new counting game in ${key}`);

  return { created: true, gameState };
}

module.exports = {
  name: 'count',
  description: 'Start a counting game in the channel',
  async execute(message, args) {
    const channelId = message.channelId;
    const guildId = message.guildId;
    const key = `${guildId}_${channelId}`;

    const activeGame = countingData.get(key);
    const subCommand = args?.[0]?.toLowerCase();

    if (subCommand === 'stop') {
      if (!activeGame) {
        return message.reply('⚠️ No active counting game found in this channel.');
      }

      countingData.delete(key);
      saveCountingData(countingData);
      return message.reply('🛑 Counting game stopped.');
    }

    if (activeGame) {
      return message.reply(
        `♻️ Counting game is active. Continue with **${activeGame.currentNumber + 1}**.`
      );
    }

    await startGame(guildId, channelId);

    await message.reply(
      '🎮 **Counting Game Started!**\n\n**How to play:**\n- Users count sequentially: 1, 2, 3, 4...\n- Each user must count after a different user\n- Wrong number resets the game back to `1`\n\nReady? Start counting with `1`!\nUse `count stop` to end it manually.'
    );
  },
  handleMessage,
  startGame,
  // Test seam only — production code never calls this.
  _debug: { countingData, readChannelRun, recoverStaleState, resetGameState },
};

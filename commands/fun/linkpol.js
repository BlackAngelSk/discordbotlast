'use strict';

const linkpol = require('../../utils/games/linkpol');

const ANSWER_TIMEOUT_MS = 60_000;

/**
 * Wait for one of `allowedIds` to be clicked by `authorId` on the game message.
 * Rejects with InteractionCollectorError when the timeout expires.
 */
function waitForClick(gameMessage, authorId, allowedIds) {
  return gameMessage.awaitMessageComponent({
    filter: (interaction) =>
      interaction.user.id === authorId && allowedIds.includes(interaction.customId),
    time: ANSWER_TIMEOUT_MS,
  });
}

async function runGame(gameMessage, { rounds, authorId, fresh }) {
  let prepared;
  try {
    const deck = await linkpol.loadDeck({ rounds: rounds + 2, force: fresh });
    prepared = await linkpol.prepareRounds(deck, { rounds });
  } catch (error) {
    console.error('Linkpol deck load failed:', error.message);
    await gameMessage
      .edit({
        embeds: [
          linkpol.buildErrorEmbed(
            'Could not reach Interpol or the profile source right now — try again in a minute.'
          ),
        ],
        components: [],
        attachments: [],
      })
      .catch(() => {});
    return;
  }

  if (!prepared.length) {
    await gameMessage
      .edit({
        embeds: [
          linkpol.buildErrorEmbed('Could not load any photos for a round — try again in a minute.'),
        ],
        components: [],
        attachments: [],
      })
      .catch(() => {});
    return;
  }

  const total = prepared.length;
  const score = { correct: 0, answered: 0 };

  for (let index = 0; index < total; index += 1) {
    const { card, buffer } = prepared[index];
    const { name: photoName, attachment } = linkpol.buildPhotoAttachment(buffer);
    const round = index + 1;

    await gameMessage.edit({
      embeds: [linkpol.buildPromptEmbed({ card, round, rounds: total, score, photoName })],
      components: [linkpol.buildAnswerRow()],
      files: [attachment],
      attachments: [],
    });

    let answer;
    try {
      answer = await waitForClick(gameMessage, authorId, ['linkpol_linkedin', 'linkpol_interpol']);
    } catch {
      await gameMessage
        .edit({
          embeds: [linkpol.buildTimeoutEmbed(score)],
          components: [],
          attachments: [],
        })
        .catch(() => {});
      return;
    }

    const guess = answer.customId === 'linkpol_linkedin' ? 'linkedin' : 'interpol';
    score.answered += 1;
    if (guess === card.kind) score.correct += 1;

    const last = index === total - 1;
    await answer.update({
      embeds: [linkpol.buildRevealEmbed({ card, round, rounds: total, score, guess, photoName })],
      components: [linkpol.buildAnsweredRow({ guess, correctKind: card.kind, last })],
    });

    let next;
    try {
      next = await waitForClick(gameMessage, authorId, ['linkpol_next']);
    } catch {
      await gameMessage
        .edit({
          embeds: [linkpol.buildTimeoutEmbed(score)],
          components: [],
          attachments: [],
        })
        .catch(() => {});
      return;
    }

    if (!last) {
      await next.deferUpdate();
      continue;
    }

    await next.update({
      embeds: [linkpol.buildSummaryEmbed({ correct: score.correct, rounds: total })],
      components: [linkpol.buildSummaryRow()],
      attachments: [],
    });
  }

  let again;
  try {
    again = await waitForClick(gameMessage, authorId, ['linkpol_again']);
  } catch {
    await gameMessage
      .edit({ components: [linkpol.buildSummaryRow({ disabled: true })] })
      .catch(() => {});
    return;
  }

  await again.deferUpdate();
  await runGame(gameMessage, { rounds, authorId, fresh: true });
}

module.exports = {
  name: 'linkpol',
  description: 'LinkedIn or Interpol? Guess if the face is a professional or a wanted fugitive',
  usage: '!linkpol [rounds 3-15]',
  aliases: ['linkedinorinterpol', 'linkedin-or-interpol', 'linkterpol'],
  category: 'fun',
  async execute(message, args = []) {
    const rounds = linkpol.parseRounds(args[0]);
    const authorId = message.author.id;
    const gameMessage = await message.reply({ embeds: [linkpol.buildLoadingEmbed()] });
    await runGame(gameMessage, { rounds, authorId, fresh: false });
  },
};

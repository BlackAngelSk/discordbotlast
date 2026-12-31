/**
 * Slash command handler: an interaction that expires before the command can
 * answer (10062 Unknown interaction / 40060 already acknowledged) is terminal.
 * It must be logged as one warning line — no stack trace and no doomed error
 * reply. Real errors keep the normal error report.
 */
'use strict';

const assert = require('assert');

const SlashCommandHandler = require('../utils/core/slashCommandHandler');
const activityTracker = require('../utils/stats/activityTracker');
const { isInteractionAckError } = require('../utils/core/interactionErrors');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.stack || error.message}`);
    failed += 1;
  }
}

function discordError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function makeInteraction() {
  const calls = { reply: [], editReply: [], followUp: [] };
  const interaction = {
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    commandName: 'help',
    guildId: 'guild-1',
    user: { id: 'user-1' },
    member: null,
    deferred: false,
    replied: false,
    async reply(payload) {
      calls.reply.push(payload);
      interaction.replied = true;
    },
    async editReply(payload) {
      calls.editReply.push(payload);
    },
    async followUp(payload) {
      calls.followUp.push(payload);
    },
  };
  return { interaction, calls };
}

function commandThrowing(error) {
  return {
    data: { name: 'help' },
    async execute() {
      throw error;
    },
  };
}

/** Run handler.handleInteraction with console.error/warn captured. */
async function run(handler, interaction) {
  const errors = [];
  const warnings = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    await handler.handleInteraction(interaction);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
  return { errors, warnings };
}

console.log('\n=== Slash interaction ack errors ===');

(async () => {
  const originalRecordActivity = activityTracker.recordActivity;
  activityTracker.recordActivity = async () => {};
  try {
    await test('isInteractionAckError matches 10062 and 40060 only', () => {
      assert.strictEqual(isInteractionAckError(discordError('Unknown interaction', 10062)), true);
      assert.strictEqual(
        isInteractionAckError({ rawError: { code: 40060 } }),
        true,
        'discord.js REST errors carry the code on rawError'
      );
      assert.strictEqual(isInteractionAckError(discordError('Missing permissions', 50013)), false);
      assert.strictEqual(isInteractionAckError(new Error('boom')), false);
      assert.strictEqual(isInteractionAckError(null), false);
    });

    await test('10062 from deferReply is swallowed with one warning and no reply', async () => {
      const handler = new SlashCommandHandler({});
      handler.commands.set('help', commandThrowing(discordError('Unknown interaction', 10062)));
      const { interaction, calls } = makeInteraction();

      const { errors, warnings } = await run(handler, interaction);

      assert.strictEqual(errors.length, 0, `unexpected error log: ${errors.join('\n')}`);
      assert.strictEqual(warnings.length, 1, `expected one warning, got: ${warnings.join('\n')}`);
      assert.ok(warnings[0].includes('help'));
      assert.ok(warnings[0].includes('10062'));
      assert.strictEqual(calls.reply.length, 0, 'must not try to reply');
      assert.strictEqual(calls.editReply.length, 0);
      assert.strictEqual(calls.followUp.length, 0);
    });

    await test('40060 (already acknowledged) is treated the same way', async () => {
      const handler = new SlashCommandHandler({});
      handler.commands.set(
        'help',
        commandThrowing({ code: 40060, message: 'already acknowledged' })
      );
      const { interaction, calls } = makeInteraction();

      const { errors, warnings } = await run(handler, interaction);

      assert.strictEqual(errors.length, 0);
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].includes('40060'));
      assert.strictEqual(calls.reply.length, 0);
      assert.strictEqual(calls.editReply.length, 0);
    });

    await test('a real command error still logs and replies with the fallback', async () => {
      const handler = new SlashCommandHandler({});
      handler.commands.set('help', commandThrowing(new Error('kaboom')));
      const { interaction, calls } = makeInteraction();

      const { errors, warnings } = await run(handler, interaction);

      assert.strictEqual(warnings.length, 0);
      assert.ok(errors.some((line) => line.includes('Error executing help:')));
      assert.strictEqual(calls.reply.length, 1);
      assert.ok(calls.reply[0].content.includes('There was an error while executing this command'));
    });

    await test('a deferred command error uses editReply', async () => {
      const handler = new SlashCommandHandler({});
      handler.commands.set('help', commandThrowing(new Error('late failure')));
      const { interaction, calls } = makeInteraction();
      interaction.deferred = true;

      const { errors } = await run(handler, interaction);

      assert.ok(errors.some((line) => line.includes('Error executing help:')));
      assert.strictEqual(calls.reply.length, 0);
      assert.strictEqual(calls.editReply.length, 1);
      assert.ok(
        calls.editReply[0].content.includes('There was an error while executing this command')
      );
    });

    await test('a failing error reply with 10062 is not logged as a second error', async () => {
      const handler = new SlashCommandHandler({});
      handler.commands.set('help', commandThrowing(new Error('render failed')));
      const { interaction } = makeInteraction();
      interaction.reply = async () => {
        throw discordError('Unknown interaction', 10062);
      };

      const { errors } = await run(handler, interaction);

      assert.ok(errors.some((line) => line.includes('Error executing help:')));
      assert.ok(
        !errors.some((line) => line.includes('Failed to send error response')),
        'should stay quiet when the fallback reply also expired'
      );
    });
  } finally {
    activityTracker.recordActivity = originalRecordActivity;
  }

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();

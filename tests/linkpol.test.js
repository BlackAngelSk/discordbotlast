/**
 * "LinkedIn or Interpol?" minigame: data normalisation, deck balance, photo
 * fetching (fake fetch, no network), payload builders and the button flow.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const linkpol = require('../utils/games/linkpol');
const command = require('../commands/fun/linkpol');

const repoRoot = path.join(__dirname, '..');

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

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeInterpolNotice(id, overrides = {}) {
  return {
    entity_id: id,
    forename: 'HOSAYN',
    name: 'BOUAFIA',
    nationalities: ['DZ'],
    date_of_birth: '1991/10/16',
    _links: {
      self: {
        href: `https://ws-public.interpol.int/notices/v1/red/${String(id).replace('/', '-')}`,
      },
      images: {
        href: `https://ws-public.interpol.int/notices/v1/red/${String(id).replace('/', '-')}/images`,
      },
      thumbnail: {
        href: `https://ws-public.interpol.int/notices/v1/red/${String(id).replace('/', '-')}/images/1`,
      },
    },
    ...overrides,
  };
}

function makeRandomUser(index) {
  return {
    name: { first: 'CARL', last: 'NOVAK' },
    nat: 'NO',
    dob: { age: 43 },
    picture: { large: `https://randomuser.me/api/portraits/men/${index}.jpg` },
  };
}

function jpegBuffer() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
}

function imageResponse(buffer = jpegBuffer(), type = 'image/jpeg') {
  return new Response(buffer, { status: 200, headers: { 'content-type': type } });
}

function seededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Fake fetch: randomuser list, Interpol list page, images list and both photo
 * endpoints. `overrides` can replace any handler or force a failure.
 */
function createFakeFetch({ users = 12, notices = 12, fail = {}, onCall } = {}) {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push(String(url));
    if (onCall) onCall(String(url));

    if (String(url).startsWith('https://randomuser.me/api/?results=')) {
      if (fail.randomuser) throw new Error('randomuser down');
      const results = Array.from({ length: users }, (_, i) => makeRandomUser(i + 1));
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (String(url).startsWith('https://ws-public.interpol.int/notices/v1/red?')) {
      if (fail.interpolList) return new Response('Access Denied', { status: 403 });
      const page = new URL(url).searchParams.get('page');
      const pageNotices = Array.from({ length: notices }, (_, i) =>
        makeInterpolNotice(`${page}-${i}`, { forename: `NAME${i}`, name: `FAMILY${i}` })
      );
      return new Response(JSON.stringify({ _embedded: { notices: pageNotices } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (String(url).endsWith('/images')) {
      if (fail.images) return new Response('nope', { status: 403 });
      return new Response(JSON.stringify({ _embedded: { images: [{ picture_id: '777' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (String(url).includes('/images/777')) {
      if (fail.interpolPhoto) return new Response('nope', { status: 403 });
      return imageResponse();
    }

    if (String(url).startsWith('https://randomuser.me/api/portraits/')) {
      if (fail.linkedinPhoto) return new Response('nope', { status: 404 });
      return imageResponse();
    }

    throw new Error(
      `unexpected fetch ${url} (${options && options.headers ? 'with headers' : ''})`
    );
  };
  return { fakeFetch, calls };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

console.log('\n=== LinkedIn or Interpol ===');

(async () => {
  await test('helpers: title case, country names, age and round parsing', () => {
    assert.strictEqual(linkpol.toTitleCase('HOSAYN BOUAFIA'), 'Hosayn Bouafia');
    assert.strictEqual(linkpol.toTitleCase("O'BRIEN"), "O'Brien");
    assert.strictEqual(linkpol.toTitleCase('JEAN-LUC'), 'Jean-Luc');
    assert.strictEqual(linkpol.countryName('SK'), 'Slovakia');
    assert.strictEqual(linkpol.countryName('DZ'), 'Algeria');
    assert.strictEqual(linkpol.countryName(null), null);

    const now = new Date();
    const dob = `${now.getUTCFullYear() - 30}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${String(now.getUTCDate()).padStart(2, '0')}`;
    assert.strictEqual(linkpol.calcAge(dob), 30);
    assert.strictEqual(linkpol.calcAge(null), null);
    assert.strictEqual(linkpol.calcAge('not a date'), null);

    assert.strictEqual(linkpol.parseRounds(undefined), linkpol.DEFAULT_ROUNDS);
    assert.strictEqual(linkpol.parseRounds('7'), 7);
    assert.strictEqual(linkpol.parseRounds('99'), linkpol.MAX_ROUNDS);
    assert.strictEqual(linkpol.parseRounds('1'), linkpol.MIN_ROUNDS);
    assert.strictEqual(linkpol.parseRounds('abc'), linkpol.DEFAULT_ROUNDS);
  });

  await test('normalizeInterpolNotice: fields, title case and photo requirement', () => {
    const card = linkpol.normalizeInterpolNotice(makeInterpolNotice('2026/20532'));
    assert.ok(card);
    assert.strictEqual(card.kind, 'interpol');
    assert.strictEqual(card.name, 'Hosayn Bouafia');
    assert.strictEqual(card.nationality, 'Algeria');
    assert.strictEqual(card.entityId, '2026/20532');
    assert.ok(card.noticeUrl.includes('ws-public.interpol.int'));
    assert.ok(card.imagesHref.endsWith('/images'));
    assert.ok(Number.isInteger(card.age));

    assert.strictEqual(
      linkpol.normalizeInterpolNotice(
        makeInterpolNotice('1', { _links: { images: { href: 'x' } } })
      ),
      null,
      'a notice without a thumbnail must be skipped'
    );
    assert.strictEqual(
      linkpol.normalizeInterpolNotice(makeInterpolNotice('1', { forename: '', name: '' })),
      null
    );
    const surnameOnly = linkpol.normalizeInterpolNotice(
      makeInterpolNotice('1', { forename: '', name: 'MONONYM', nationalities: ['SK', 'CZ'] })
    );
    assert.strictEqual(surnameOnly.name, 'Mononym');
    assert.strictEqual(surnameOnly.nationality, 'Slovakia, Czechia');
  });

  await test('normalizeRandomUser: fields and photo requirement', () => {
    const card = linkpol.normalizeRandomUser(makeRandomUser(3));
    assert.ok(card);
    assert.strictEqual(card.kind, 'linkedin');
    assert.strictEqual(card.name, 'Carl Novak');
    assert.strictEqual(card.nationality, 'Norway');
    assert.strictEqual(card.age, 43);
    assert.strictEqual(card.photoUrl, 'https://randomuser.me/api/portraits/men/3.jpg');
    assert.strictEqual(linkpol.normalizeRandomUser({ name: { first: 'A' }, picture: {} }), null);
  });

  await test('buildDeck: balanced mix, no repeats, respects pool limits', () => {
    const linkedin = Array.from({ length: 10 }, (_, i) =>
      linkpol.normalizeRandomUser(makeRandomUser(i + 1))
    );
    const interpol = Array.from({ length: 10 }, (_, i) =>
      linkpol.normalizeInterpolNotice(makeInterpolNotice(`i${i}`))
    );
    const rng = seededRng(42);

    const deck = linkpol.buildDeck({ linkedin, interpol, rounds: 6, rng });
    assert.strictEqual(deck.length, 6);
    const interpolCount = deck.filter((card) => card.kind === 'interpol').length;
    assert.ok(interpolCount >= 1 && interpolCount <= 5, `bad mix: ${interpolCount} interpol`);
    const keys = deck.map((card) => card.entityId || card.photoUrl);
    assert.strictEqual(new Set(keys).size, keys.length, 'duplicate card in deck');

    const deterministic = linkpol.buildDeck({ linkedin, interpol, rounds: 6, rng: seededRng(42) });
    assert.deepStrictEqual(
      deck.map((card) => card.entityId || card.photoUrl),
      deterministic.map((card) => card.entityId || card.photoUrl)
    );

    const linkedinHeavy = linkpol.buildDeck({
      linkedin,
      interpol: interpol.slice(0, 1),
      rounds: 5,
      rng,
    });
    assert.strictEqual(linkedinHeavy.length, 5);
    assert.strictEqual(linkedinHeavy.filter((card) => card.kind === 'interpol').length, 1);

    const interpolHeavy = linkpol.buildDeck({
      linkedin: linkedin.slice(0, 1),
      interpol,
      rounds: 5,
      rng,
    });
    assert.strictEqual(interpolHeavy.length, 5);
    assert.strictEqual(interpolHeavy.filter((card) => card.kind === 'linkedin').length, 1);

    assert.deepStrictEqual(linkpol.buildDeck({ linkedin: [], interpol: [], rounds: 5 }), []);
    assert.strictEqual(linkpol.buildDeck({ linkedin, interpol, rounds: 99 }).length, 20);
  });

  await test('pickDistinctPages never loops forever on a constant rng', () => {
    const pages = linkpol.pickDistinctPages(3, () => 0.5);
    assert.ok(pages.length >= 1 && pages.length <= 3);
    const varied = linkpol.pickDistinctPages(3, seededRng(7));
    assert.strictEqual(new Set(varied).size, 3);
  });

  await test('loadDeck: fetches both pools with browser headers and mixes them', async () => {
    linkpol.resetCaches();
    let sawInterpolHeaders = false;
    const { fakeFetch } = createFakeFetch({
      onCall: (url) => {
        if (url.includes('ws-public.interpol.int')) sawInterpolHeaders = true;
      },
    });
    const deck = await linkpol.loadDeck({ rounds: 4, fetchImpl: fakeFetch, rng: seededRng(1) });
    assert.strictEqual(deck.length, 4);
    assert.ok(deck.some((card) => card.kind === 'linkedin'));
    assert.ok(deck.some((card) => card.kind === 'interpol'));
    assert.ok(sawInterpolHeaders);
  });

  await test('loadDeck: Interpol 403 (Akamai) without a cached pool rejects', async () => {
    linkpol.resetCaches();
    const { fakeFetch } = createFakeFetch({ fail: { interpolList: true } });
    await assert.rejects(
      () => linkpol.loadDeck({ rounds: 4, fetchImpl: fakeFetch, rng: seededRng(1) }),
      /Could not load the line-up right now/
    );
  });

  await test('loadDeck: a failed refresh falls back to the cached pool', async () => {
    linkpol.resetCaches();
    const { fakeFetch } = createFakeFetch();
    await linkpol.loadDeck({ rounds: 4, fetchImpl: fakeFetch, rng: seededRng(1) });

    const broken = createFakeFetch({ fail: { interpolList: true, randomuser: true } });
    const deck = await linkpol.loadDeck({
      rounds: 4,
      fetchImpl: broken.fakeFetch,
      rng: seededRng(1),
      force: true,
    });
    assert.strictEqual(deck.length, 4);
  });

  await test('fetchPhotoBuffer: resolves the full Interpol picture and caches it', async () => {
    linkpol.resetCaches();
    const { fakeFetch, calls } = createFakeFetch();
    const card = linkpol.normalizeInterpolNotice(makeInterpolNotice('2026/1'));

    const first = await linkpol.fetchPhotoBuffer(card, { fetchImpl: fakeFetch });
    assert.ok(Buffer.isBuffer(first) && first.length > 0);
    assert.ok(calls.some((url) => url.endsWith('/images')));
    assert.ok(calls.some((url) => url.endsWith('/images/777')));

    const callsBefore = calls.length;
    const second = await linkpol.fetchPhotoBuffer(card, { fetchImpl: fakeFetch });
    assert.strictEqual(second, first, 'cached buffer should be reused');
    assert.strictEqual(calls.length, callsBefore, 'cached photo must not refetch');
  });

  await test('fetchPhotoBuffer: randomuser photo, and null on any failure', async () => {
    linkpol.resetCaches();
    const { fakeFetch } = createFakeFetch();
    const linkedin = linkpol.normalizeRandomUser(makeRandomUser(5));
    const buffer = await linkpol.fetchPhotoBuffer(linkedin, { fetchImpl: fakeFetch });
    assert.ok(Buffer.isBuffer(buffer));

    linkpol.resetCaches();
    const broken = createFakeFetch({ fail: { images: true, linkedinPhoto: true } });
    const interpol = linkpol.normalizeInterpolNotice(makeInterpolNotice('2026/2'));
    assert.strictEqual(
      await linkpol.fetchPhotoBuffer(interpol, { fetchImpl: broken.fakeFetch }),
      null
    );
    assert.strictEqual(
      await linkpol.fetchPhotoBuffer(linkedin, { fetchImpl: broken.fakeFetch }),
      null
    );
    assert.strictEqual(await linkpol.fetchPhotoBuffer(null, { fetchImpl: broken.fakeFetch }), null);
  });

  await test('prepareRounds: drops cards whose photo failed and respects rounds', async () => {
    linkpol.resetCaches();
    const { fakeFetch } = createFakeFetch();
    const cards = Array.from({ length: 6 }, (_, i) =>
      linkpol.normalizeRandomUser(makeRandomUser(i + 1))
    );
    // Card 2's photo 404s.
    const fetchImpl = async (url, options) => {
      if (String(url).endsWith('/men/2.jpg')) return new Response('nope', { status: 404 });
      return fakeFetch(url, options);
    };
    const rounds = await linkpol.prepareRounds(cards, { rounds: 4, fetchImpl });
    assert.strictEqual(rounds.length, 4);
    assert.ok(rounds.every(({ card, buffer }) => card && Buffer.isBuffer(buffer)));
    assert.ok(!rounds.some(({ card }) => card.photoUrl.endsWith('/men/2.jpg')));
  });

  await test('prompt/reveal/summary embeds carry the right fields and verdicts', () => {
    const interpolCard = linkpol.normalizeInterpolNotice(makeInterpolNotice('2026/20532'));
    const linkedinCard = linkpol.normalizeRandomUser(makeRandomUser(1));
    const score = { correct: 1, answered: 2 };

    const prompt = linkpol
      .buildPromptEmbed({ card: interpolCard, round: 2, rounds: 5, score })
      .toJSON();
    assert.strictEqual(prompt.title, '💼 LinkedIn or 🚔 Interpol?');
    assert.ok(
      prompt.fields.some((field) => field.name === 'Name' && field.value === 'Hosayn Bouafia')
    );
    assert.ok(prompt.footer.text.includes('Round 2/5'));
    assert.strictEqual(prompt.image.url, 'attachment://linkpol-photo.jpg');
    assert.ok(!JSON.stringify(prompt).includes('2026/20532'), 'prompt leaks the answer');
    assert.ok(
      !JSON.stringify(prompt).includes(interpolCard.noticeUrl),
      'prompt leaks the answer link'
    );

    const right = linkpol
      .buildRevealEmbed({
        card: interpolCard,
        round: 2,
        rounds: 5,
        score: { correct: 2, answered: 2 },
        guess: 'interpol',
      })
      .toJSON();
    assert.strictEqual(right.title, '✅ Correct!');
    assert.strictEqual(right.color, 0x57f287);
    assert.ok(JSON.stringify(right).includes('2026/20532'));
    assert.ok(JSON.stringify(right).includes(interpolCard.noticeUrl));

    const wrong = linkpol
      .buildRevealEmbed({
        card: linkedinCard,
        round: 3,
        rounds: 5,
        score: { correct: 1, answered: 3 },
        guess: 'interpol',
      })
      .toJSON();
    assert.strictEqual(wrong.title, '❌ Wrong guess!');
    assert.strictEqual(wrong.color, 0xed4245);
    assert.ok(JSON.stringify(wrong).includes('randomuser.me'));

    const perfect = linkpol.buildSummaryEmbed({ correct: 5, rounds: 5 }).toJSON();
    assert.ok(perfect.description.includes('5/5') && perfect.description.includes('100%'));
    assert.strictEqual(perfect.color, 0x57f287);
    const awful = linkpol.buildSummaryEmbed({ correct: 0, rounds: 5 }).toJSON();
    assert.strictEqual(awful.color, 0xed4245);
  });

  await test('button rows: answer row, locked verdict row, summary row', () => {
    const answer = linkpol.buildAnswerRow().toJSON();
    assert.deepStrictEqual(
      answer.components.map((button) => [button.custom_id, Boolean(button.disabled)]),
      [
        ['linkpol_linkedin', false],
        ['linkpol_interpol', false],
      ]
    );

    const locked = linkpol
      .buildAnsweredRow({ guess: 'linkedin', correctKind: 'interpol', last: false })
      .toJSON();
    const buttons = locked.components;
    assert.strictEqual(buttons.length, 3);
    assert.ok(
      buttons.every((button) => button.custom_id !== 'linkpol_linkedin' || button.disabled)
    );
    assert.strictEqual(buttons[0].style, 4, 'wrong pick should be red (Danger)');
    assert.strictEqual(buttons[1].style, 3, 'correct answer should be green (Success)');
    assert.strictEqual(buttons[2].custom_id, 'linkpol_next');
    assert.strictEqual(buttons[2].label, 'Next person');
    assert.strictEqual(Boolean(buttons[2].disabled), false);

    const finalRow = linkpol
      .buildAnsweredRow({ guess: 'interpol', correctKind: 'interpol', last: true })
      .toJSON();
    assert.strictEqual(finalRow.components[2].label, 'See results');

    const summary = linkpol.buildSummaryRow().toJSON();
    assert.strictEqual(summary.components[0].custom_id, 'linkpol_again');
    assert.strictEqual(Boolean(summary.components[0].disabled), false);
    assert.strictEqual(
      linkpol.buildSummaryRow({ disabled: true }).toJSON().components[0].disabled,
      true
    );
  });

  await test('command metadata and prefix/slash surface', () => {
    assert.strictEqual(command.name, 'linkpol');
    assert.strictEqual(command.category, 'fun');
    assert.ok(command.aliases.includes('linkedinorinterpol'));
    assert.strictEqual(typeof command.execute, 'function');

    const minigame = require('../commands/fun/minigame');
    assert.ok(minigame.description.includes('LinkedIn or Interpol'));

    const fs = require('fs');
    const botMap = fs.readFileSync(path.join(repoRoot, 'docs', 'BotMap.md'), 'utf8');
    assert.ok(botMap.includes('### Fun (35 files)'), 'BotMap fun count not bumped');
    assert.ok(botMap.includes('linkpol.js'), 'BotMap is missing linkpol.js');
  });

  await test('command flow: three rounds, score, reveal and summary (fake Discord)', async () => {
    const originalLoadDeck = linkpol.loadDeck;
    const originalPrepareRounds = linkpol.prepareRounds;

    const cards = [
      linkpol.normalizeInterpolNotice(makeInterpolNotice('2026/1')),
      linkpol.normalizeRandomUser(makeRandomUser(1)),
      linkpol.normalizeRandomUser(makeRandomUser(2)),
    ];
    linkpol.loadDeck = async () => cards;
    linkpol.prepareRounds = async () => cards.map((card) => ({ card, buffer: jpegBuffer() }));

    try {
      const authorId = 'user-1';
      const edits = [];
      const updates = [];
      const deferred = [];
      const queue = [];

      const makeInteraction = (customId) => ({
        customId,
        user: { id: authorId },
        async update(payload) {
          updates.push(payload);
          return payload;
        },
        async deferUpdate() {
          deferred.push(customId);
          return undefined;
        },
      });

      const gameMessage = {
        async edit(payload) {
          edits.push(payload);
          return gameMessage;
        },
        async awaitMessageComponent({ filter }) {
          const next = queue.shift();
          if (!next) throw new Error('InteractionCollectorError: time');
          assert.ok(filter(next), `filter rejected ${next.customId}`);
          return next;
        },
      };

      const replies = [];
      const message = {
        author: { id: authorId },
        async reply(payload) {
          replies.push(payload);
          return gameMessage;
        },
      };

      // Round 1 (Interpol card): guess LinkedIn → wrong. Round 2 (LinkedIn): correct.
      // Round 3 (LinkedIn): guess Interpol → wrong. Then the "Play again" wait times out.
      queue.push(makeInteraction('linkpol_linkedin'));
      queue.push(makeInteraction('linkpol_next'));
      queue.push(makeInteraction('linkpol_linkedin'));
      queue.push(makeInteraction('linkpol_next'));
      queue.push(makeInteraction('linkpol_interpol'));
      queue.push(makeInteraction('linkpol_next'));

      await command.execute(message, ['3']);

      assert.strictEqual(replies.length, 1, 'should reply once with the loading embed');
      assert.ok(replies[0].embeds[0].toJSON().description.includes('Pulling a fresh line-up'));

      // 3 prompt edits (one per round) with the attached photo.
      const promptEdits = edits.filter((edit) => edit.components && edit.files);
      assert.strictEqual(promptEdits.length, 3);
      for (const edit of promptEdits) {
        assert.strictEqual(edit.attachments.length, 0, 'old attachments must be cleared');
        assert.strictEqual(edit.files[0].name, 'linkpol-photo.jpg');
        assert.strictEqual(edit.embeds[0].toJSON().image.url, 'attachment://linkpol-photo.jpg');
      }

      // 3 reveal updates + 1 summary update.
      assert.strictEqual(updates.length, 4);
      const reveals = updates.slice(0, 3).map((payload) => payload.embeds[0].toJSON());
      assert.deepStrictEqual(
        reveals.map((embed) => embed.title),
        ['❌ Wrong guess!', '✅ Correct!', '❌ Wrong guess!']
      );
      const summary = updates[3].embeds[0].toJSON();
      assert.ok(
        summary.description.includes('**1/3**'),
        `unexpected summary: ${summary.description}`
      );
      assert.strictEqual(updates[3].components[0].components[0].data.custom_id, 'linkpol_again');
      assert.strictEqual(updates[3].attachments.length, 0, 'summary should drop the photo');

      assert.deepStrictEqual(
        deferred,
        ['linkpol_next', 'linkpol_next'],
        'only non-final Next clicks are deferred'
      );

      // The Play again wait timed out → the last edit disables the button.
      const lastEdit = edits[edits.length - 1];
      assert.strictEqual(lastEdit.components[0].toJSON().components[0].disabled, true);
    } finally {
      linkpol.loadDeck = originalLoadDeck;
      linkpol.prepareRounds = originalPrepareRounds;
    }
  });

  await test('command flow: deck failure shows an error and stops', async () => {
    const originalLoadDeck = linkpol.loadDeck;
    linkpol.loadDeck = async () => {
      throw new Error('Could not load the line-up right now (HTTP 403).');
    };
    try {
      const edits = [];
      const gameMessage = {
        async edit(payload) {
          edits.push(payload);
          return gameMessage;
        },
        async awaitMessageComponent() {
          throw new Error('should not wait for a click after a load failure');
        },
      };
      const message = {
        author: { id: 'user-2' },
        async reply() {
          return gameMessage;
        },
      };

      await command.execute(message, []);
      assert.strictEqual(edits.length, 1);
      const embed = edits[0].embeds[0].toJSON();
      assert.ok(embed.description.includes('Could not reach Interpol'));
      assert.deepStrictEqual(edits[0].components, []);
    } finally {
      linkpol.loadDeck = originalLoadDeck;
    }
  });

  await test('command flow: timeout mid-game shows the timeout embed', async () => {
    const originalLoadDeck = linkpol.loadDeck;
    const originalPrepareRounds = linkpol.prepareRounds;
    const card = linkpol.normalizeRandomUser(makeRandomUser(1));
    linkpol.loadDeck = async () => [card];
    linkpol.prepareRounds = async () => [{ card, buffer: jpegBuffer() }];

    try {
      const edits = [];
      const gameMessage = {
        async edit(payload) {
          edits.push(payload);
          return gameMessage;
        },
        async awaitMessageComponent() {
          throw new Error('InteractionCollectorError: time');
        },
      };
      const message = {
        author: { id: 'user-3' },
        async reply() {
          return gameMessage;
        },
      };

      await command.execute(message, ['1']);
      const lastEdit = edits[edits.length - 1];
      const embed = lastEdit.embeds[0].toJSON();
      assert.ok(embed.title.includes('timed out'));
      assert.ok(embed.description.includes('0/0'));
    } finally {
      linkpol.loadDeck = originalLoadDeck;
      linkpol.prepareRounds = originalPrepareRounds;
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();

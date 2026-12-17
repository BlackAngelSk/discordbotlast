'use strict';

/**
 * Poker table renderer.
 *
 * Composes a full Texas Hold'em table picture (wooden rail + felt artwork from
 * assets/poker/table-felt.svg, player avatars in their seats, stacks, bets,
 * community cards and the pot) into a single PNG attachment.
 *
 * Everything is plain SVG fed through @resvg/resvg-js, the same pipeline
 * utils/games/cardBoardRenderer.js uses. Avatars are remote Discord CDN URLs,
 * so they are fetched once, cached in memory and inlined as data URIs.
 */

const { AttachmentBuilder } = require('discord.js');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

let Resvg;
try {
  ({ Resvg } = require('@resvg/resvg-js'));
} catch {
  Resvg = null;
}

const TABLE_ART_PATH = path.join(__dirname, '..', '..', 'assets', 'poker', 'table-felt.svg');

const CANVAS = { width: 1000, height: 580 };
const SEAT = { cx: 500, cy: 278, rx: 378, ry: 160 };
const FONT = 'DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif';
const AVATAR_TTL_MS = 10 * 60 * 1000;
const AVATAR_FAIL_TTL_MS = 60 * 1000;

const SUIT_COLOR = {
  '♠': '#111827',
  '♣': '#111827',
  '♥': '#dc2626',
  '♦': '#dc2626',
};

const avatarCache = new Map();
let tableArtCache = null;

// ────────────────────────────────────────────
// Artwork
// ────────────────────────────────────────────

function loadTableArt() {
  if (tableArtCache !== null) return tableArtCache;
  try {
    const raw = fs.readFileSync(TABLE_ART_PATH, 'utf8');
    const inner = raw
      .replace(/<\?xml[^>]*\?>/i, '')
      .replace(/^[\s\S]*?<svg[^>]*>/i, '')
      .replace(/<\/svg>\s*$/i, '');
    tableArtCache = inner;
  } catch {
    tableArtCache = '';
  }
  return tableArtCache;
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatChips(amount) {
  const n = Number(amount) || 0;
  return n.toLocaleString('en-US');
}

function shortName(name, max = 13) {
  const text = String(name || 'Player');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function textWidth(text, fontSize) {
  return String(text).length * fontSize * 0.56;
}

// ────────────────────────────────────────────
// Avatars
// ────────────────────────────────────────────

async function fetchAvatarDataUri(url) {
  if (!url) return null;

  const cached = avatarCache.get(url);
  if (cached) {
    const ttl = cached.uri ? AVATAR_TTL_MS : AVATAR_FAIL_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.uri;
  }

  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'DiscordBot/1.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new Error('empty avatar');
    const uri = `data:image/png;base64,${buffer.toString('base64')}`;
    avatarCache.set(url, { uri, at: Date.now() });
    return uri;
  } catch {
    avatarCache.set(url, { uri: null, at: Date.now() });
    return null;
  }
}

async function resolveAvatars(players) {
  const resolved = [];
  for (const player of players) {
    const dataUri = player.avatarData || (await fetchAvatarDataUri(player.avatarUrl));
    resolved.push({ ...player, avatarData: dataUri || null });
  }
  return resolved;
}

function clearAvatarCache() {
  avatarCache.clear();
}

// ────────────────────────────────────────────
// Seat geometry
// ────────────────────────────────────────────

function seatPoint(seatIndex, seatCount) {
  // Seat 0 sits at the bottom centre; the rest go clockwise around the ellipse.
  const angle = Math.PI / 2 + (seatIndex * 2 * Math.PI) / seatCount;
  return {
    x: SEAT.cx + SEAT.rx * Math.cos(angle),
    y: SEAT.cy + SEAT.ry * Math.sin(angle),
  };
}

function avatarRadius(seatCount) {
  if (seatCount <= 3) return 46;
  if (seatCount <= 4) return 42;
  if (seatCount <= 6) return 36;
  return 32;
}

// ────────────────────────────────────────────
// Cards
// ────────────────────────────────────────────

function playingCardMarkup(card, x, y, w, h, hidden = false) {
  if (hidden || !card) {
    return `<g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(w * 0.14)}" fill="#1e3a8a"/>
      <rect x="${x + 3}" y="${y + 3}" width="${w - 6}" height="${h - 6}" rx="${Math.round(
        w * 0.11
      )}" fill="none" stroke="#93c5fd" stroke-opacity="0.65" stroke-width="1.2"/>
      <path d="M ${x + w / 2} ${y + h * 0.3} L ${x + w * 0.78} ${y + h * 0.62} L ${
        x + w / 2
      } ${y + h * 0.72} L ${x + w * 0.22} ${y + h * 0.62} Z" fill="#93c5fd" fill-opacity="0.5"/>
    </g>`;
  }

  const color = SUIT_COLOR[card.suit] || '#111827';
  const rankSize = Math.round(w * 0.34);
  const pipSize = Math.round(w * 0.52);

  return `<g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(
      w * 0.14
    )}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.4"/>
    <text x="${x + w * 0.12}" y="${y + rankSize + 2}" font-family="${FONT}" font-size="${rankSize}" font-weight="700" fill="${color}">${escapeXml(
      card.rank
    )}</text>
    <text x="${x + w * 0.12}" y="${y + rankSize * 2 + 2}" font-family="${FONT}" font-size="${Math.round(
      rankSize * 0.92
    )}" fill="${color}">${escapeXml(card.suit)}</text>
    <text x="${x + w / 2}" y="${y + h * 0.82}" text-anchor="middle" font-family="${FONT}" font-size="${pipSize}" fill="${color}" fill-opacity="0.22">${escapeXml(
      card.suit
    )}</text>
  </g>`;
}

function emptyCardSlot(x, y, w, h) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(
    w * 0.14
  )}" fill="#000000" fill-opacity="0.18" stroke="#f6e7bd" stroke-opacity="0.18" stroke-width="1.6" stroke-dasharray="7 6"/>`;
}

function renderCommunity(community, state) {
  const cards = community || [];
  const w = 74;
  const h = 104;
  const gap = 10;
  const total = 5 * w + 4 * gap;
  const startX = SEAT.cx - total / 2;
  const y = 240;

  let markup = '';
  for (let i = 0; i < 5; i++) {
    const x = startX + i * (w + gap);
    if (cards[i]) {
      markup += playingCardMarkup(cards[i], x, y, w, h, false);
    } else {
      markup += emptyCardSlot(x, y, w, h);
    }
  }

  const potY = 204;
  const potLabel = `POT ${formatChips(state.pot || 0)}`;
  const potWidth = Math.max(132, textWidth(potLabel, 20) + 74);

  const chips = [0, 1, 2]
    .map((i) => {
      const cx = SEAT.cx - potWidth / 2 + 26 + i * 7;
      const cy = potY + 6 - i * 5;
      return `<ellipse cx="${cx}" cy="${cy}" rx="12" ry="5" fill="${
        ['#f8fafc', '#38bdf8', '#fbbf24'][i]
      }" stroke="#0f172a" stroke-opacity="0.5" stroke-width="1"/>`;
    })
    .join('');

  return `<g>
    <rect x="${SEAT.cx - potWidth / 2}" y="${potY - 21}" width="${potWidth}" height="42" rx="21" fill="#0b1220" fill-opacity="0.72" stroke="#f6e7bd" stroke-opacity="0.28" stroke-width="1.4"/>
    ${chips}
    <text x="${SEAT.cx + 14}" y="${potY + 8}" text-anchor="middle" font-family="${FONT}" font-size="20" font-weight="700" letter-spacing="1.4" fill="#fde68a">${escapeXml(
      potLabel
    )}</text>
    ${markup}
  </g>`;
}

// ────────────────────────────────────────────
// Seats
// ────────────────────────────────────────────

function avatarMarkup(player, point, radius) {
  const clipId = `seatClip${player.seatIndex ?? 0}`;
  const ringColor = player.winner
    ? '#fbbf24'
    : player.folded
      ? '#64748b'
      : player.allIn
        ? '#f59e0b'
        : '#e2e8f0';
  const ringWidth = player.winner || player.isTurn ? 5 : 3;
  const opacity = player.folded ? 0.42 : 1;

  const halo = player.isTurn
    ? `<circle cx="${point.x}" cy="${point.y}" r="${radius + 13}" fill="none" stroke="#fbbf24" stroke-opacity="0.28" stroke-width="7"/>
       <circle cx="${point.x}" cy="${point.y}" r="${radius + 7}" fill="#fbbf24" fill-opacity="0.12"/>`
    : '';

  const inner = player.avatarData
    ? `<image x="${point.x - radius}" y="${point.y - radius}" width="${radius * 2}" height="${
        radius * 2
      }" preserveAspectRatio="xMidYMid slice" href="${player.avatarData}" clip-path="url(#${clipId})"/>`
    : `<circle cx="${point.x}" cy="${point.y}" r="${radius - 1}" fill="#1e293b"/>
       <text x="${point.x}" y="${point.y + radius * 0.28}" text-anchor="middle" font-family="${FONT}" font-size="${Math.round(
         radius * 0.8
       )}" font-weight="700" fill="#cbd5e1">${escapeXml(
         String(player.username || '?')
           .slice(0, 2)
           .toUpperCase()
       )}</text>`;

  return `<g opacity="${opacity}">
    ${halo}
    <defs><clipPath id="${clipId}"><circle cx="${point.x}" cy="${point.y}" r="${
      radius - 1
    }"/></clipPath></defs>
    <circle cx="${point.x}" cy="${point.y}" r="${radius}" fill="#0b1220" fill-opacity="0.85"/>
    ${inner}
    <circle cx="${point.x}" cy="${point.y}" r="${radius}" fill="none" stroke="${ringColor}" stroke-width="${ringWidth}"/>
  </g>`;
}

function plateMarkup(player, point, radius, ux, uy) {
  const name = shortName(player.username);
  const status = player.winner
    ? 'WINNER'
    : player.folded
      ? 'FOLDED'
      : player.allIn
        ? 'ALL-IN'
        : `${formatChips(player.chips)} chips`;
  const statusColor = player.winner
    ? '#fbbf24'
    : player.folded
      ? '#f87171'
      : player.allIn
        ? '#fbbf24'
        : '#94a3b8';

  const width =
    Math.max(96, Math.max(textWidth(name, 14), textWidth(status, 12)) + 30) +
    (player.isButton ? 22 : 0);
  const height = 38;

  let cx;
  let cy;
  if (Math.abs(uy) > Math.abs(ux)) {
    // Top / bottom seat: the plate sits outside the felt ellipse.
    cx = point.x;
    cy = point.y - uy * (radius + 22);
  } else {
    cx = point.x;
    cy = point.y + radius + 24;
  }

  const x = cx - width / 2;
  const y = cy - height / 2;

  const borderColor = player.winner ? '#fbbf24' : '#ffffff';
  const borderOpacity = player.winner ? 0.7 : 0.12;
  const textX = cx + (player.isButton ? 11 : 0);

  const dealer = player.isButton
    ? `<circle cx="${x + 17}" cy="${y + height / 2}" r="10" fill="#f8fafc"/>
       <text x="${x + 17}" y="${y + height / 2 + 4}" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="700" fill="#0f172a">D</text>`
    : '';

  return `<g>
    <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="11" fill="#080f1c" fill-opacity="0.86" stroke="${borderColor}" stroke-opacity="${borderOpacity}" stroke-width="1.2"/>
    <text x="${textX}" y="${y + 17}" text-anchor="middle" font-family="${FONT}" font-size="14" font-weight="700" fill="#f8fafc">${escapeXml(
      name
    )}</text>
    <text x="${textX}" y="${y + 31}" text-anchor="middle" font-family="${FONT}" font-size="12" fill="${statusColor}">${escapeXml(
      status
    )}</text>
    ${dealer}
  </g>`;
}

function renderSeat(player, point, seatCount, state) {
  const radius = avatarRadius(seatCount);
  const dirX = SEAT.cx - point.x;
  const dirY = SEAT.cy - point.y;
  const length = Math.hypot(dirX, dirY) || 1;
  const ux = dirX / length;
  const uy = dirY / length;
  const vertical = Math.abs(uy) > Math.abs(ux);
  // Perpendicular to the radius, used to fan chips/cards sideways for the
  // top and bottom seats so they never run into the board or the pot pill.
  const px = -uy;
  const py = ux;

  const parts = [avatarMarkup(player, point, radius), plateMarkup(player, point, radius, ux, uy)];

  // Hole cards: toward the middle for side seats, sideways for top/bottom seats.
  const cards = player.hole || [];
  if (state.showCards && cards.length > 0) {
    const cw = 28;
    const ch = 40;
    const gap = 4;
    const offset = radius + 28;
    const centerX = vertical ? point.x + px * offset : point.x + ux * offset;
    const centerY = vertical ? point.y + py * offset : point.y + uy * offset;
    const startX = centerX - (cards.length * cw + (cards.length - 1) * gap) / 2;
    const cardOpacity = player.folded ? 0.35 : 1;
    const cardMarkup = cards
      .slice(0, 2)
      .map((card, i) =>
        playingCardMarkup(card, startX + i * (cw + gap), centerY - ch / 2, cw, ch, !player.reveal)
      )
      .join('');
    parts.push(`<g opacity="${cardOpacity}">${cardMarkup}</g>`);
  }

  // Bet chips between the player and the pot.
  if (state.showBets && player.bet > 0) {
    const label = formatChips(player.bet);
    const width = textWidth(label, 13) + 42;
    const betX = vertical
      ? point.x - px * (radius + 58)
      : point.x + ux * (radius + 22) + (py < 0 ? px : -px) * 62;
    const betY = vertical
      ? point.y - py * (radius + 58)
      : point.y + uy * (radius + 22) + (py < 0 ? py : -py) * 62;
    const bx = betX - width / 2;
    const by = betY - 12;
    parts.push(`<g>
      <rect x="${bx}" y="${by}" width="${width}" height="24" rx="12" fill="#fbbf24" fill-opacity="0.16" stroke="#fbbf24" stroke-opacity="0.55" stroke-width="1.2"/>
      <ellipse cx="${bx + 14}" cy="${by + 12}" rx="7" ry="3.4" fill="#fbbf24" stroke="#0f172a" stroke-opacity="0.4" stroke-width="0.8"/>
      <ellipse cx="${bx + 14}" cy="${by + 9}" rx="7" ry="3.4" fill="#fde68a" stroke="#0f172a" stroke-opacity="0.4" stroke-width="0.8"/>
      <text x="${bx + 26}" y="${by + 16.5}" font-family="${FONT}" font-size="13" font-weight="700" fill="#fde68a">${escapeXml(
        label
      )}</text>
    </g>`);
  }

  return parts.join('\n');
}

function renderEmptySeat(point, seatCount) {
  const radius = avatarRadius(seatCount);
  return `<g opacity="0.35">
    <circle cx="${point.x}" cy="${point.y}" r="${radius}" fill="#000000" fill-opacity="0.22" stroke="#f6e7bd" stroke-opacity="0.5" stroke-width="2" stroke-dasharray="8 7"/>
    <text x="${point.x}" y="${point.y + 9}" text-anchor="middle" font-family="${FONT}" font-size="24" fill="#f6e7bd" fill-opacity="0.75">+</text>
  </g>`;
}

// ────────────────────────────────────────────
// Chrome
// ────────────────────────────────────────────

function badgeMarkup(state) {
  const phase = String(state.phaseLabel || state.mode || 'LOBBY').toUpperCase();
  const hand = state.handNumber ? `HAND #${state.handNumber} · ` : '';
  const label = `${hand}${phase}`;
  const width = textWidth(label, 13) + 34;

  return `<g>
    <rect x="58" y="58" width="${width}" height="30" rx="15" fill="#080f1c" fill-opacity="0.78" stroke="#f6e7bd" stroke-opacity="0.3" stroke-width="1.2"/>
    <text x="${58 + width / 2}" y="78" text-anchor="middle" font-family="${FONT}" font-size="13" font-weight="700" letter-spacing="1.2" fill="#fde68a">${escapeXml(
      label
    )}</text>
  </g>`;
}

function blindsMarkup(state) {
  if (!state.smallBlind && !state.bigBlind) return '';
  const label = `BLINDS ${formatChips(state.smallBlind || 0)} / ${formatChips(
    state.bigBlind || 0
  )}`;
  const width = textWidth(label, 12) + 30;
  return `<g>
    <rect x="${CANVAS.width - 58 - width}" y="58" width="${width}" height="30" rx="15" fill="#080f1c" fill-opacity="0.78" stroke="#f6e7bd" stroke-opacity="0.22" stroke-width="1.2"/>
    <text x="${CANVAS.width - 58 - width / 2}" y="78" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="700" letter-spacing="1.1" fill="#cbd5e1">${escapeXml(
      label
    )}</text>
  </g>`;
}

function noteMarkup(state) {
  if (!state.note) return '';
  const centered = state.showPot === false;
  const y = centered ? 306 : 376;
  const size = centered ? 18 : 15;
  return `<text x="${SEAT.cx}" y="${y}" text-anchor="middle" font-family="${FONT}" font-size="${size}" font-weight="600" fill="#e2e8f0" fill-opacity="0.92">${escapeXml(
    state.note
  )}</text>`;
}

// ────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────

function buildPokerTableSvg(state = {}) {
  const seatCount = clamp(state.maxSeats || 6, 2, 8);
  const players = Array.isArray(state.players) ? state.players : [];

  const bySeat = new Map();
  players.forEach((player, index) => {
    const seat = Number.isInteger(player.seatIndex) ? player.seatIndex : index;
    if (seat >= 0 && seat < seatCount) bySeat.set(seat, { ...player, seatIndex: seat });
  });

  const seatMarkup = [];
  for (let seat = 0; seat < seatCount; seat++) {
    const point = seatPoint(seat, seatCount);
    const player = bySeat.get(seat);
    if (player) {
      seatMarkup.push(renderSeat(player, point, seatCount, state));
    } else if (state.showEmptySeats !== false) {
      seatMarkup.push(renderEmptySeat(point, seatCount));
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}">
  <rect x="0" y="0" width="${CANVAS.width}" height="${CANVAS.height}" fill="#050a12"/>
  ${loadTableArt()}
  ${state.showPot === false ? '' : renderCommunity(state.community, state)}
  ${seatMarkup.join('\n  ')}
  ${badgeMarkup(state)}
  ${blindsMarkup(state)}
  ${noteMarkup(state)}
</svg>`;
}

function svgToPngBuffer(svg) {
  if (Resvg) {
    try {
      const renderer = new Resvg(svg, { fitTo: { mode: 'original' } });
      const png = renderer.render().asPng();
      return Buffer.isBuffer(png) ? png : Buffer.from(png);
    } catch {
      // fall through to external converters
    }
  }

  const rsvg = spawnSync('rsvg-convert', ['-f', 'png'], {
    input: Buffer.from(svg, 'utf8'),
    maxBuffer: 20 * 1024 * 1024,
  });
  if (rsvg.status === 0 && rsvg.stdout) {
    return Buffer.isBuffer(rsvg.stdout) ? rsvg.stdout : Buffer.from(rsvg.stdout);
  }

  const magick = spawnSync('magick', ['svg:-', 'png:-'], {
    input: Buffer.from(svg, 'utf8'),
    maxBuffer: 20 * 1024 * 1024,
  });
  if (magick.status === 0 && magick.stdout) {
    return Buffer.isBuffer(magick.stdout) ? magick.stdout : Buffer.from(magick.stdout);
  }

  return null;
}

/** Render the table to a PNG buffer (null when no SVG backend is available). */
async function renderPokerTablePng(state = {}) {
  const players = await resolveAvatars(Array.isArray(state.players) ? state.players : []);
  return svgToPngBuffer(buildPokerTableSvg({ ...state, players }));
}

/** Build a Discord attachment for the table picture. */
async function pokerTableAttachment(state = {}, filename = 'poker-table.png') {
  const png = await renderPokerTablePng(state);
  if (!png) return null;
  return new AttachmentBuilder(png, { name: filename });
}

module.exports = {
  CANVAS,
  buildPokerTableSvg,
  pokerTableAttachment,
  renderPokerTablePng,
  seatPoint,
  avatarRadius,
  fetchAvatarDataUri,
  clearAvatarCache,
};

// ============================================================
//  bot.js — command router + /slip flow + booking flow.
//  The brain's commands live here; the engine (parser +
//  sportybet) does the actual work.
// ============================================================
'use strict';

const { fetchFixtures, createBooking } = require('./sportybet');
const { resolveSlip } = require('./parser');

const REGION = 'ng'; // default; /region comes later
const FIXTURES_TTL = 300_000; // 5 min — be nice to upstream
const MIN_BOOKING_GAP_MS = 1500;
const MIN_SLIP_GAP_MS = 1200; // per-chat cooldown
const PENDING_TTL_MS = 15 * 60 * 1000;
const MAX_MSG = 3800; // Telegram hard limit is 4096

// ---------- fixtures cache (fresh → stale fallback → fail) ----------
const cache = { region: null, ts: 0, events: null, inflight: null };

async function getEvents(region) {
  if (cache.region === region && cache.events && Date.now() - cache.ts < FIXTURES_TTL) {
    return cache.events;
  }
  if (cache.inflight && cache.region === region) return cache.inflight;
  cache.region = region;
  cache.inflight = fetchFixtures({ region })
    .then((events) => {
      cache.events = events;
      cache.ts = Date.now();
      cache.inflight = null;
      return events;
    })
    .catch((err) => {
      cache.inflight = null;
      if (cache.events && cache.region === region) {
        console.error('fixtures: stale fallback:', err.message);
        return cache.events; // last-known-good beats failing
      }
      throw err;
    });
  return cache.inflight;
}

// ---------- state ----------
const pending = new Map(); // slipId -> {selections, region, n, odds, created}
const lastSlipAt = new Map(); // chatId -> ts
let lastBookingAt = 0;

// ---------- helpers ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const TZ = { ng: 'Africa/Lagos', gh: 'Africa/Accra', ke: 'Africa/Nairobi', tz: 'Africa/Dar_es_Salaam', ug: 'Africa/Kampala', zm: 'Africa/Lusaka' };

function fmtKick(ts) {
  try {
    return new Date(ts).toLocaleString('en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      timeZone: TZ[REGION] || 'Africa/Lagos',
    });
  } catch { return ''; }
}

const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const num = (i) => (i < 10 ? NUM[i] : `${i + 1}.`);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function newSlipId() {
  return Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 5);
}

// ---------- messages ----------
const HELP = `🧠 <b>MUGEN</b> — your personal slip assistant

Send me your games as text. I match them to <b>live odds</b> and hand you a <b>SportyBet booking code</b>.

<b>Example:</b>
<code>Inter win
Inter vs Lazio over 2.5
Lazio win or draw</code>

<b>Commands</b>
/slip &lt;text&gt; — build a slip (or just send text)
/status — engine health

Supported: team wins · over/under · double chance (1x, x2, 12) · draw · draw-no-bet

I prepare slips — <i>you</i> place the bet. Not affiliated with SportyBet. 18+ gamble responsibly.`;

function statusText() {
  const fresh = cache.events && Date.now() - cache.ts < FIXTURES_TTL;
  const mins = cache.ts ? Math.round((Date.now() - cache.ts) / 60000) : null;
  const up = process.uptime();
  const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60);
  return `⚙️ <b>MUGEN status</b>
uptime: ${h}h ${m}m
fixtures: ${fresh ? `fresh (${mins}m ago) · ${cache.events.length} events` : mins != null ? `stale (${mins}m old)` : 'cold — none loaded yet'}
pending slips: ${pending.size}
region: ${REGION.toUpperCase()}`;
}

// ---------- slip composition ----------
function composeSlip(slip) {
  const resolved = slip.legs.filter((l) => l.status === 'resolved');
  const lines = [];

  if (slip.manual) {
    lines.push(`⚠️ <b>Live data unavailable</b>`);
    if (slip.upstreamError) lines.push(`<i>${esc(slip.upstreamError)}</i>`);
    lines.push('', `Your text, trimmed:`);
    slip.legs.forEach((l, i) => {
      lines.push(`${num(i)} ${esc(l.raw)}`);
      if (l.pickLabel) lines.push(`   → ${esc(l.pickLabel)}`);
    });
    lines.push('', `Try again shortly for odds + booking code.`);
    return { text: lines.join('\n'), keyboard: null };
  }

  lines.push(`🎯 <b>Your slip</b> — ${resolved.length}/${slip.totalCount} matched`);
  if (slip.combinedOdds) lines.push(`Combined odds: <b>${slip.combinedOdds.toFixed(2)}</b>`);
  lines.push('');

  let shown = 0;
  for (const l of slip.legs) {
    if (l.status === 'resolved') {
      const kick = l.kickoff ? ` · ${fmtKick(l.kickoff)}` : '';
      const tour = l.tournament ? `<i>${esc(l.tournament)}${esc(kick)}</i>\n` : '';
      const wrote = l.displayOdds && Math.abs(l.displayOdds - l.odds) > 0.005
        ? ` <s>${l.displayOdds.toFixed(2)}</s>` : '';
      lines.push(`${num(shown)} <b>${esc(l.home)} vs ${esc(l.away)}</b>`);
      if (tour) lines.push(tour.trimEnd());
      lines.push(`→ ${esc(l.pickLabel)} @${l.odds}${wrote}`);
      lines.push('');
      shown++;
    } else if (l.status !== 'manual') {
      lines.push(`❌ ${esc(l.reason || l.raw)}`);
      lines.push(`<i>“${esc(l.raw)}”</i>`);
      lines.push('');
    }
  }

  let text = lines.join('\n').trim();
  if (text.length > MAX_MSG) text = text.slice(0, MAX_MSG - 20) + '\n…';

  const keyboard = resolved.length
    ? { inline_keyboard: [[{ text: `🎫 Get booking code (${resolved.length})`, callback_data: `bk:${storeSlip(slip, resolved)}` }]] }
    : null;

  return { text, keyboard };
}

function storeSlip(slip, resolved) {
  const id = newSlipId();
  // opportunistic cleanup of expired entries
  for (const [k, v] of pending) if (Date.now() - v.created > PENDING_TTL_MS) pending.delete(k);
  pending.set(id, {
    selections: resolved.map((l) => ({
      eventId: l.eventId,
      marketId: l.marketId,
      outcomeId: l.outcomeId,
      ...(l.specifier ? { specifier: l.specifier } : {}),
    })),
    region: REGION,
    n: resolved.length,
    odds: slip.combinedOdds ? slip.combinedOdds.toFixed(2) : '—',
    created: Date.now(),
  });
  return id;
}

// ---------- /slip ----------
async function onSlip(rawText, chatId, tg) {
  const text = String(rawText || '').trim();
  if (text.length < 3) {
    return tg.sendMessage(chatId, 'Send me your games, e.g.\n<code>Inter win\nInter vs Lazio over 2.5</code>', { parse_mode: 'HTML' });
  }
  if (text.length > 4000) return tg.sendMessage(chatId, 'Too long — max 4000 characters.');

  const now = Date.now();
  if (now - (lastSlipAt.get(chatId) || 0) < MIN_SLIP_GAP_MS) return;
  lastSlipAt.set(chatId, now);

  await tg.typing(chatId);

  let slip;
  try {
    const events = await getEvents(REGION);
    slip = resolveSlip(text, events);
  } catch (err) {
    console.error('parse upstream:', err.message);
    slip = resolveSlip(text, null);
    slip.upstreamError = err.friendly || 'Live data unavailable right now.';
  }

  const { text: msg, keyboard } = composeSlip(slip);
  const resolved = slip.legs.filter((l) => l.status === 'resolved').length;
  if (!slip.manual && resolved === 0) {
    await tg.sendMessage(chatId, `${msg}\n\n💡 Tip: check team spellings, or add the opponent (<code>TeamA vs TeamB</code>).`, { parse_mode: 'HTML' });
    return;
  }
  await tg.sendMessage(chatId, msg, keyboard ? { reply_markup: keyboard } : {});
}

// ---------- booking button ----------
async function onBook(slipId, cbq, tg) {
  const item = pending.get(slipId);
  const chatId = cbq.message && cbq.message.chat ? cbq.message.chat.id : null;
  if (!chatId) return tg.answer(cbq.id);
  if (!item || Date.now() - item.created > PENDING_TTL_MS) {
    pending.delete(slipId);
    return tg.answer(cbq.id, '⚠️ This slip expired — send it again to rebuild.');
  }

  await tg.answer(cbq.id, 'Booking…');
  await tg.typing(chatId);

  const now = Date.now();
  if (now - lastBookingAt < MIN_BOOKING_GAP_MS) {
    await tg.sendMessage(chatId, 'One moment — previous booking still settling…');
    return;
  }
  lastBookingAt = now;

  try {
    const data = await createBooking(item.selections, { region: item.region });
    if (!data.shareCode) throw new Error('SportyBet did not return a booking code.');
    const url = String(data.shareURL || `https://www.sportybet.com/${item.region}/?shareCode=${data.shareCode}`).replace(/^http:/i, 'https:');
    const exp = data.deadline ? fmtKick(data.deadline) : null;

    const text = [
      `✅ <b>Booking code: <code>${esc(data.shareCode)}</code></b>`,
      exp ? `Expires ${esc(exp)} · ` : '',
      `${item.n} leg${item.n === 1 ? '' : 's'} · combined ${esc(item.odds)}`,
      '',
      `Open below — SportyBet loads your slip. <i>You</i> set the stake and confirm.`,
    ].join('\n');

    pending.delete(slipId);
    await tg.sendMessage(chatId, text, {
      reply_markup: { inline_keyboard: [[{ text: '📲 Open in SportyBet', url }]] },
    });
  } catch (err) {
    console.error('booking failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message || 'Booking failed.')} Try again shortly.`);
  }
}

// ---------- router ----------
async function handleUpdate(u, tg) {
  if (u.callback_query) {
    const cb = u.callback_query;
    const data = String(cb.data || '');
    if (data.startsWith('bk:')) return onBook(data.slice(3), cb, tg);
    return tg.answer(cb.id);
  }

  const msg = u.message;
  if (!msg) return;

  if (msg.photo) {
    return tg.sendMessage(msg.chat.id, '📸 Screenshot reading arrives in Milestone 4 — for now, send your games as text.');
  }
  if (typeof msg.text !== 'string') return;

  const text = msg.text.trim();
  const chatId = msg.chat.id;

  if (text.startsWith('/')) {
    const first = text.split(/\s+/);
    const cmd = first[0].split('@')[0].toLowerCase();
    const args = text.slice(first[0].length).trim();
    switch (cmd) {
      case '/start':
      case '/help':
        return tg.sendMessage(chatId, HELP);
      case '/status':
        return tg.sendMessage(chatId, statusText());
      case '/slip':
        return onSlip(args || (msg.reply_to_message && msg.reply_to_message.text) || '', chatId, tg);
      default:
        return tg.sendMessage(chatId, 'Unknown command — try /help');
    }
  }

  // plain text = build a slip
  return onSlip(text, chatId, tg);
}

module.exports = { handleUpdate, warmup };

// Pre-fill the fixtures cache (called at boot, retried until the
// upstream rate-limit cools down) so the first /slip answers instantly.
async function warmup() {
  const events = await getEvents(REGION);
  console.log(`🔥 fixtures warmed: ${events.length} events`);
  return events;
}

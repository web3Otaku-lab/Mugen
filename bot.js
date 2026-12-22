// ============================================================
//  bot.js — command router + all commands.
//  M1: /slip (text → slip → booking code button)
//  M2: /code (read any slip) · /merge · /cut · /build (target odds)
//  The engine (parser + sportybet) does the actual work.
// ============================================================
'use strict';

const { fetchFixtures, createBooking, readBooking } = require('./sportybet');
const { resolveSlip } = require('./parser');

const REGION = 'ng'; // default; /region comes later
const FIXTURES_TTL = 300_000; // 5 min — be nice to upstream
const MIN_BOOKING_GAP_MS = 1500;
const MIN_SLIP_GAP_MS = 1200; // per-chat cooldown
const PENDING_TTL_MS = 15 * 60 * 1000;
const MAX_MSG = 3800; // Telegram hard limit is 4096
const MAX_LEGS = 50; // SportyBet booking cap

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
    return new Date(Number(ts)).toLocaleString('en-GB', {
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

function cooldown(chatId) {
  const now = Date.now();
  if (now - (lastSlipAt.get(chatId) || 0) < MIN_SLIP_GAP_MS) return false;
  lastSlipAt.set(chatId, now);
  return true;
}

async function gateBooking() {
  const now = Date.now();
  if (now - lastBookingAt < MIN_BOOKING_GAP_MS) {
    await sleep(MIN_BOOKING_GAP_MS - (now - lastBookingAt));
  }
  lastBookingAt = Date.now();
}

function round2(x) { return Math.round(x * 100) / 100; }

// ---------- messages ----------
const HELP = `🧠 <b>MUGEN</b> — your personal slip assistant

<b>Build slips</b>
Send text (or <code>/slip</code>):
<code>Inter win
Inter vs Lazio over 2.5</code>

<b>Surgery on existing codes</b>
<code>/code ABC123</code> — inspect a booking code
<code>/merge ABC123 DEF456</code> — combine slips
<code>/cut ABC123 2 5</code> — drop legs #2 and #5
<code>/build 1000</code> — generate a slip with combined odds ≥ target

<b>Other</b>
<code>/status</code> — engine health

Supported in text slips: wins · over/under · double chance · draw · draw-no-bet

I prepare slips — <i>you</i> place the bet. Not affiliated with SportyBet. 18+.`;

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

// ============================================================
//  /slip — text → slip → booking button
// ============================================================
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

async function onSlip(rawText, chatId, tg) {
  const text = String(rawText || '').trim();
  if (text.length < 3) {
    return tg.sendMessage(chatId, 'Send me your games, e.g.\n<code>Inter win\nInter vs Lazio over 2.5</code>', { parse_mode: 'HTML' });
  }
  if (text.length > 4000) return tg.sendMessage(chatId, 'Too long — max 4000 characters.');
  if (!cooldown(chatId)) return;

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

// ============================================================
//  booking button (shared by /slip and /build)
// ============================================================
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
  await gateBooking();

  try {
    const data = await createBooking(item.selections, { region: item.region });
    if (!data.shareCode) throw new Error('SportyBet did not return a booking code.');
    pending.delete(slipId);
    await sendBooked(chatId, tg, data, item.n, item.odds);
  } catch (err) {
    console.error('booking failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message || 'Booking failed.')} Try again shortly.`);
  }
}

// shared "here's your code" reply
async function sendBooked(chatId, tg, data, nLegs, combinedStr, notes = []) {
  const url = String(data.shareURL || `https://www.sportybet.com/${REGION}/?shareCode=${data.shareCode}`).replace(/^http:\/\//i, 'https://');
  const lines = [`✅ <b>New code: <code>${esc(data.shareCode)}</code></b>`];
  lines.push(`${nLegs} leg${nLegs === 1 ? '' : 's'}${combinedStr ? ` · combined ${esc(combinedStr)}` : ''}`);
  if (data.deadline) lines.push(`expires ${fmtKick(data.deadline)}`);
  if (notes.length) lines.push('', ...notes.map((n) => `• ${esc(n)}`));
  lines.push('', 'Open below — SportyBet loads it. <i>You</i> set the stake and confirm.');
  await tg.sendMessage(chatId, lines.join('\n'), {
    reply_markup: { inline_keyboard: [[{ text: '📲 Open in SportyBet', url }]] },
  });
}

// ============================================================
//  /code — read + display any booking code
// ============================================================
// Pair ticket.selections with display data from outcomes[]
function legPairs(data) {
  const sels = (data.ticket && data.ticket.selections) || [];
  const outs = data.outcomes || [];
  return sels.map((s, i) => {
    let ev = null;
    if (outs.length === sels.length && outs[i] && outs[i].eventId === s.eventId) {
      ev = outs[i];
    } else {
      ev = outs.find((o) =>
        o.eventId === s.eventId &&
        (o.markets || []).some((m) => String(m.id) === String(s.marketId))
      ) || outs.find((o) => o.eventId === s.eventId) || null;
    }
    const mkt = ev ? (ev.markets || []).find((m) => String(m.id) === String(s.marketId)) : null;
    const outc = mkt && (mkt.outcomes || []).length ? mkt.outcomes[0] : null;
    return { sel: s, ev, mkt, outc };
  });
}

function combinedFrom(pairs) {
  let p = 1, all = true;
  for (const { outc } of pairs) {
    const o = outc && parseFloat(outc.odds);
    if (!o) { all = false; break; }
    p *= o;
  }
  return all && pairs.length ? round2(p) : null;
}

function describeCode(data, code) {
  const pairs = legPairs(data);
  const combined = combinedFrom(pairs);
  const lines = [];
  lines.push(`🔍 <b>Code <code>${esc(code)}</code></b> — ${pairs.length} leg${pairs.length === 1 ? '' : 's'}${combined ? ` · combined <b>${combined}</b>` : ''}`);
  if (data.deadline) lines.push(`expires ${fmtKick(data.deadline)}`);
  const un = data.unavailableOutcomes || [];
  if (un.length) lines.push(`⚠️ ${un.length} selection(s) currently unavailable`);
  lines.push('');

  pairs.slice(0, 18).forEach(({ ev, mkt, outc }, i) => {
    const teams = ev ? `<b>${esc(ev.homeTeamName)} vs ${esc(ev.awayTeamName)}</b>` : '<b>?</b>';
    const tour = ev && ev.sport && ev.sport.category && ev.sport.category.tournament
      ? esc(ev.sport.category.tournament.name) : '';
    const kick = ev ? ` · ${fmtKick(ev.estimateStartTime)}` : '';
    const pick = mkt && outc ? `${esc(outc.desc)} (${esc(mkt.desc)})` : '';
    const odds = outc && outc.odds ? ` @${outc.odds}` : '';
    lines.push(`${num(i)} ${teams}`);
    if (tour || kick) lines.push(`<i>${tour}${esc(kick)}</i>`);
    if (pick) lines.push(`→ ${pick}${odds}`);
    lines.push('');
  });
  if (pairs.length > 18) lines.push(`… +${pairs.length - 18} more legs`);

  lines.push(`💡 <code>/merge A B</code> · <code>/cut ${esc(code)} 2</code> · <code>/build 1000</code>`);
  let text = lines.join('\n');
  if (text.length > MAX_MSG) text = text.slice(0, MAX_MSG - 20) + '\n…';
  return text;
}

async function onCode(rawArgs, chatId, tg) {
  const code = String(rawArgs || '').trim().split(/\s+/)[0] || '';
  if (!code) return tg.sendMessage(chatId, 'Usage: <code>/code ABC123</code>', { parse_mode: 'HTML' });
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  try {
    const data = await readBooking(code, { region: REGION });
    await tg.sendMessage(chatId, describeCode(data, code.toUpperCase()));
  } catch (err) {
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  /merge — combine codes into one new booking code
// ============================================================
function combineSelections(codeResults) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  const oddsList = [];

  for (const { data } of codeResults) {
    const pairs = legPairs(data);
    for (const { sel, outc } of pairs) {
      const key = `${sel.eventId}|${sel.marketId}|${sel.specifier || ''}|${sel.outcomeId}`;
      // exact duplicates only — SportyBet allows multiple different
      // picks on the same match (their own codes do it), so no
      // one-per-event rule here.
      if (seen.has(key)) { dropped.push({ sel, why: 'duplicate pick' }); continue; }
      if (kept.length >= MAX_LEGS) { dropped.push({ sel, why: '50-leg cap' }); continue; }
      seen.add(key);
      kept.push(sel);
      oddsList.push(outc && parseFloat(outc.odds) || null);
    }
  }
  const allOdds = oddsList.every(Boolean);
  const combined = allOdds && kept.length ? round2(oddsList.reduce((a, b) => a * b, 1)) : null;
  return { kept, dropped, combined };
}

async function onMerge(rawArgs, chatId, tg) {
  const codes = String(rawArgs || '').toUpperCase().match(/[A-Z0-9]{4,12}/g) || [];
  const uniq = [...new Set(codes)];
  if (uniq.length < 2) {
    return tg.sendMessage(chatId, 'Usage: <code>/merge ABC123 DEF456</code> (2+ codes)', { parse_mode: 'HTML' });
  }
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);

  try {
    const results = [];
    for (const c of uniq.slice(0, 8)) {
      results.push({ code: c, data: await readBooking(c, { region: REGION }) });
      await sleep(400); // gentle on upstream
    }
    const { kept, dropped, combined } = combineSelections(results);
    if (!kept.length) {
      return tg.sendMessage(chatId, 'Nothing to merge — every pick was a duplicate or conflict.');
    }

    await gateBooking();
    const data = await createBooking(kept, { region: REGION });
    if (!data.shareCode) throw new Error('No booking code returned.');

    const notes = [];
    if (dropped.length) {
      const byWhy = {};
      for (const d of dropped) byWhy[d.why] = (byWhy[d.why] || 0) + 1;
      notes.push(`skipped ${dropped.length}: ` + Object.entries(byWhy).map(([w, n]) => `${n} ${w}`).join(', '));
    }
    if (kept.length < uniq.length * 1) { /* nothing extra */ }
    await sendBooked(chatId, tg, data, kept.length, combined ? String(combined) : null, notes);
  } catch (err) {
    console.error('merge failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  /cut — remove legs by number, rebook the rest
// ============================================================
async function onCut(rawArgs, chatId, tg) {
  const tokens = String(rawArgs || '').trim().toUpperCase().split(/[\s,]+/).filter(Boolean);
  const code = tokens[0] || '';
  const nums = tokens.slice(1).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!code || !nums.length) {
    return tg.sendMessage(chatId, 'Usage: <code>/cut ABC123 2 5</code> — removes legs #2 and #5 (see numbers in <code>/code</code>)', { parse_mode: 'HTML' });
  }
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);

  try {
    const data = await readBooking(code, { region: REGION });
    const sels = (data.ticket && data.ticket.selections) || [];
    if (!sels.length) return tg.sendMessage(chatId, 'That code has no legs to cut.');
    const cutSet = new Set(nums);
    for (const n of cutSet) {
      if (n > sels.length) {
        return tg.sendMessage(chatId, `Leg #${n} doesn't exist — that code has ${sels.length} leg${sels.length === 1 ? '' : 's'}.`);
      }
    }
    const kept = sels.filter((_, i) => !cutSet.has(i + 1));
    if (!kept.length) return tg.sendMessage(chatId, 'That would remove every leg — nothing left to book.');

    await gateBooking();
    const fresh = await createBooking(kept, { region: REGION });
    if (!fresh.shareCode) throw new Error('No booking code returned.');

    await sendBooked(chatId, tg, fresh, kept.length, null, [`removed ${cutSet.size} leg${cutSet.size === 1 ? '' : 's'} from ${code.toUpperCase()}`]);
  } catch (err) {
    console.error('cut failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  /build — generate a slip hitting a target combined odds
//  v1 heuristic: safest favorites first, one per match,
//  spread across tournaments. M3 swaps this for the model.
// ============================================================
function pickFavorites(events) {
  const cands = [];
  for (const ev of events) {
    const m = (ev.markets || []).find((m) => /^1x2$/i.test(m.desc) && !/2up/i.test(m.desc));
    if (!m) continue;
    const outs = (m.outcomes || []).filter((o) => o.odds && Number(o.isActive ?? 1) !== 0);
    if (!outs.length) continue;
    const fav = outs.reduce((a, b) => (parseFloat(a.odds) <= parseFloat(b.odds) ? a : b));
    const odds = parseFloat(fav.odds);
    // Real-pick band: skip dead favorites (<1.40) and coin flips (>3.60)
    if (!Number.isFinite(odds) || odds < 1.4 || odds > 3.6) continue;
    cands.push({ ev, fav, odds, tour: ev.tournament || 'Other' });
  }
  // LONGEST first: fewer legs to hit the target = less compounded
  // bookmaker margin = better true probability (the anti-stacking rule)
  cands.sort((a, b) => b.odds - a.odds || a.ev.estimateStartTime - b.ev.estimateStartTime);
  return cands;
}

function composeToTarget(cands, target, maxLegs) {
  const cap = Math.min(MAX_LEGS, maxLegs || MAX_LEGS);
  const tourCount = new Map();
  const chosen = [];
  let product = 1;

  const tryPick = (c, enforceCap) => {
    if (chosen.length >= cap) return false;
    if (enforceCap && (tourCount.get(c.tour) || 0) >= 8) return false;
    chosen.push(c);
    tourCount.set(c.tour, (tourCount.get(c.tour) || 0) + 1);
    product *= c.odds;
    return true;
  };

  // pass 1: diversity cap per tournament; pass 2: ignore it if short
  for (const pass of [true, false]) {
    for (const c of cands) {
      if (product >= target || chosen.length >= cap) break;
      if (chosen.includes(c)) continue;
      tryPick(c, pass);
    }
    if (product >= target) break;
  }
  return { chosen, product: round2(product), reached: product >= target };
}

async function onBuild(rawArgs, chatId, tg) {
  const tokens = String(rawArgs || '').trim().split(/[\s,]+/).filter(Boolean);
  const target = parseFloat((tokens[0] || '').replace(/[^\d.]/g, ''));
  const maxLegs = parseInt(tokens[1], 10);
  if (!Number.isFinite(target) || target < 1.05 || target > 100000) {
    return tg.sendMessage(chatId, 'Usage: <code>/build 1000</code> (target combined odds)\noptional: <code>/build 50 8</code> = target 50, max 8 legs', { parse_mode: 'HTML' });
  }
  if (Number.isFinite(maxLegs) && (maxLegs < 2 || maxLegs > MAX_LEGS)) {
    return tg.sendMessage(chatId, 'Legs must be between 2 and 50.');
  }
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);

  try {
    const events = await getEvents(REGION);
    const cands = pickFavorites(events);
    if (!cands.length) return tg.sendMessage(chatId, 'No suitable fixtures found right now — try again later.');

    const { chosen, product, reached } = composeToTarget(cands, target, maxLegs);
    if (!chosen.length) return tg.sendMessage(chatId, 'Could not compose a slip from current fixtures.');

    const legs = chosen.map((c) => {
      const side = c.fav.desc === 'Home' ? c.ev.homeTeamName
        : c.fav.desc === 'Away' ? c.ev.awayTeamName
        : null;
      return {
        status: 'resolved',
        eventId: c.ev.eventId,
        home: c.ev.homeTeamName,
        away: c.ev.awayTeamName,
        kickoff: c.ev.estimateStartTime,
        tournament: c.tour,
        marketId: 1,
        outcomeId: c.fav.id,
        specifier: null,
        pickLabel: side ? `${side} to win` : 'Draw',
        odds: c.odds,
        displayOdds: null,
      };
    });

    const slip = {
      legs,
      combinedOdds: product,
      resolvedCount: legs.length,
      totalCount: legs.length,
      manual: false,
    };

    const { text, keyboard } = composeSlip(slip);
    const header = `🤖 <b>MUGEN build</b> — target ≥ ${target}${reached ? '' : ` ⚠️ best effort ${product}`}\n\n`;
    await tg.sendMessage(chatId, header + text, keyboard ? { reply_markup: keyboard } : {});
  } catch (err) {
    console.error('build failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  router
// ============================================================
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
    const parts = text.split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();
    const args = text.slice(parts[0].length).trim();
    switch (cmd) {
      case '/start':
      case '/help':
        return tg.sendMessage(chatId, HELP);
      case '/status':
        return tg.sendMessage(chatId, statusText());
      case '/slip':
        return onSlip(args || (msg.reply_to_message && msg.reply_to_message.text) || '', chatId, tg);
      case '/code':
        return onCode(args, chatId, tg);
      case '/merge':
        return onMerge(args, chatId, tg);
      case '/cut':
        return onCut(args, chatId, tg);
      case '/build':
        return onBuild(args, chatId, tg);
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

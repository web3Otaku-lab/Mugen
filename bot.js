// ============================================================
//  bot.js — command router + all commands.
//  M1: /slip (text → slip → booking code button)
//  M2: /code · /merge · /cut · /build (target odds + date windows)
//  M3: model-scored slips · /swap · /stats (math brain)
//  The engine (parser + sportybet + model) does the actual work.
// ============================================================
'use strict';

const { fetchFixtures, createBooking, readBooking, getEventBrief } = require('./sportybet');
const track = require('./track');
const stats = require('./stats');
const { resolveSlip } = require('./parser');
const gemini = require('./gemini');
const model = require('./model');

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
    .then(async (events) => {
      // corners/cards pricing rates (top-5 leagues, stats key) — best-effort,
      // never blocks fixtures: without the key those markets just don't score
      try { await stats.attachStats(events); } catch (e) { console.error('stats attach skipped:', e.message); }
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
const bookedLog = []; // session history for /stats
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
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;

// ---------- date windows (Africa/Lagos, UTC+1, no DST) ----------
const WAT_OFFSET_MS = 3600_000;

function lagosDayStart(ts) {
  const d = new Date(ts + WAT_OFFSET_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - WAT_OFFSET_MS;
}

function windowRange(win, now = Date.now()) {
  const DAY = 86400_000;
  const dayStart = lagosDayStart(now);
  switch (win) {
    case 'today': return [now, dayStart + DAY];
    case 'tomorrow': return [dayStart + DAY, dayStart + 2 * DAY];
    case 'tonight': {
      const until2am = dayStart + 2 * 3600_000;
      return [now, now < until2am ? until2am : dayStart + DAY + 2 * 3600_000];
    }
    case 'week': return [now, now + 7 * DAY];
    default: return null;
  }
}

const WIN_WORDS = ['today', 'tomorrow', 'tonight', 'week'];

// ---------- messages ----------
const HELP = `🧠 <b>MUGEN</b> — your personal slip builder for SportyBet

<b>Start here</b>
<code>/build 10 games today</code> — ten researched value games
<code>/build 50</code> — a slip around 50 combined odds
paste a booking code (one or several) — every leg listed with the math
send a screenshot — I read the slip

<b>Build from your own games</b>
Send text (or <code>/slip</code>):
<code>Inter win
Inter vs Lazio over 2.5
Aston Villa btts yes</code>
windows: <code>/build 100 tomorrow</code> · <code>/build 20 tonight</code> · <code>/build 300 week</code>
cap legs: <code>/build 50 8</code>

<b>Code surgery</b>
<code>/code ABC123</code> — inspect a code (legs, odds, combined)
<code>/keep ABC123</code> + match list — rebuild keeping only the matches you name
<code>/merge ABC123 DEF456</code> — combine codes
<code>/cut ABC123 2 5</code> — drop legs #2 and #5
<code>/swap ABC123</code> — score every leg, replace the worst one (shows the math)

<b>Brain</b>
<code>/stats</code> — model health, market margins, today's best edges
<code>/ask question</code> — ask the AI about edges, odds, your tickets
<code>/track</code> — every booked code auto-tracked → hit-rate, P/L, calibration

<b>Screenshots</b>
📸 send a photo of any slip — I read the legs, score them, and can book them

<b>Tips</b>
• every build leg shows market · outcome plus model vs board math
• auto-builds only take legs the model rates ≥55% — no lottery tickets
• one pick per game, always
<code>/status</code> — engine health

Supported in text slips: wins · over/under · double chance · draw · draw-no-bet · btts · handicap · correct score · winning margin · clean sheet · team totals · exactly N goals · goal range · corners · cards

I prepare slips — <i>you</i> place the bet. Not affiliated with SportyBet. 18+.`;

function statusText() {
  const fresh = cache.events && Date.now() - cache.ts < FIXTURES_TTL;
  const mins = cache.ts ? Math.round((Date.now() - cache.ts) / 60000) : null;
  const up = process.uptime();
  const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60);
  return `⚙️ <b>MUGEN status</b>
uptime: ${h}h ${m}m
fixtures: ${fresh ? `fresh (${mins}m ago) · ${cache.events.length} events` : mins != null ? `stale (${mins}m old)` : 'cold — none loaded yet'}
ai: ${gemini.enabled() ? `on (${gemini.model()})` : 'off — add GEMINI_API_KEY'}
pending slips: ${pending.size}
booked this session: ${bookedLog.length}
region: ${REGION.toUpperCase()}`;
}

// ============================================================
//  M4 — screenshot intake + AI failure messages
// ============================================================
function aiFailReason(reason) {
  if (reason === 'no-key') return '🧠 AI layer not activated yet — add the GEMINI_API_KEY on Render (M4 setup).';
  if (reason === 'quota') return "⚠️ Gemini's free daily quota is used up — it resets at midnight Pacific. Send your games as text for now.";
  if (reason === 'blocked') return 'Gemini declined to read that image — try a clearer crop or send as text.';
  if (reason === 'network') return '⚠️ Could not reach the AI service — try again shortly, or send as text.';
  return `⚠️ AI read failed (code: ${esc(String(reason))}) — send your games as text, and tell me this code.`;
}

async function onPhoto(msg, tg) {
  const chatId = msg.chat.id;
  if (!gemini.enabled()) {
    return tg.sendMessage(chatId, aiFailReason('no-key'));
  }
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  try {
    const photo = msg.photo[msg.photo.length - 1]; // largest = best quality
    const b64 = await tg.downloadPhoto(photo.file_id);
    const r = await gemini.toSlipText({ imageB64: b64 });
    if (!r.ok) {
      console.error('gemini photo failed:', r.reason);
      return tg.sendMessage(chatId, aiFailReason(r.reason));
    }
    if (!r.text) {
      return tg.sendMessage(chatId, "📸 I couldn't find any picks in that screenshot — try a tighter crop, or send the games as text.");
    }
    console.log('📥 gemini slip:', JSON.stringify(r.text).slice(0, 300));
    return onSlip(r.text, chatId, tg, true); // cooldown already applied above
  } catch (err) {
    console.error('photo failed:', err.message);
    return tg.sendMessage(chatId, `⚠️ Couldn't read that photo (${esc(err.message)}). Send the games as text instead.`);
  }
}

// ============================================================
//  /slip — text → slip → booking button (model-scored)
// ============================================================
function composeSlip(slip, events = null) {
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

  // model scoring (M3) — needs the fixtures for fits
  const scores = events ? model.scoreSlipLegs(slip.legs, events) : slip.legs.map(() => null);
  const flags = events ? model.correlationFlags(slip.legs) : [];
  const center = events ? model.boardCenter(events) : 0;
  let valueLegs = 0;
  scores.forEach((s) => { if (s && s.family !== 'ANCHOR' && s.edge > 0.005 && s.evPct > 0) valueLegs++; });

  lines.push(`🎯 <b>Your slip</b> — ${resolved.length}/${slip.totalCount} matched`);
  if (slip.combinedOdds) {
    const longshot = slip.combinedOdds >= 1000
      ? '\n⚠️ long-shot territory — each extra leg multiplies hard. For playable combos use an odds target: <code>/build50 today</code>'
      : '';
    lines.push(`Combined odds: <b>${slip.combinedOdds.toFixed(2)}</b>${longshot}`);
  }
  lines.push('');

  let shown = 0;
  for (let i = 0; i < slip.legs.length; i++) {
    const l = slip.legs[i];
    if (l.status === 'resolved') {
      const kick = l.kickoff ? ` · ${fmtKick(l.kickoff)}` : '';
      const tour = l.tournament ? `<i>${esc(l.tournament)}${esc(kick)}</i>\n` : '';
      const wrote = l.displayOdds && Math.abs(l.displayOdds - l.odds) > 0.005
        ? ` <s>${l.displayOdds.toFixed(2)}</s>` : '';
      lines.push(`${num(shown)} <b>${esc(l.home)} vs ${esc(l.away)}</b>`);
      if (tour) lines.push(tour.trimEnd());
      lines.push(`→ ${esc(l.pickLabel)} @${l.odds}${wrote}`);
      const s = scores[i];
      if (s && s.family !== 'ANCHOR' && Math.abs(s.edge) > 0.01) {
        const rel = Math.abs(s.bias - center);
        const tension = rel >= 0.04 ? ` · event tension ${pp(s.bias - center)}` : '';
        lines.push(`   <i>model ${(s.modelP * 100).toFixed(1)}% vs fair ${(s.fairP * 100).toFixed(1)}% → ${pp(s.edge)}${tension} · EV ${pct(s.evPct)}</i>`);
      }
      lines.push('');
      shown++;
    } else if (l.status !== 'manual') {
      lines.push(`❌ ${esc(l.reason || l.raw)}`);
      lines.push(`<i>“${esc(l.raw)}”</i>`);
      lines.push('');
    }
  }

  if (events && resolved.length) {
    const val = valueLegs
      ? `⚡ value legs: <b>${valueLegs}/${resolved.length}</b> (model finds mispricing)`
      : `fair pricing only — no positive edges in this slip`;
    lines.push(`<i>${val} · NB goals model, anchored on 1X2</i>`);
  }
  if (flags.length) {
    lines.push('', `⚠️ <b>correlation</b>:`);
    for (const f of flags.slice(0, 4)) lines.push(`• ${esc(f)}`);
  }

  let text = lines.join('\n').trim();
  if (text.length > MAX_MSG) text = text.slice(0, MAX_MSG - 20) + '\n…';

  const keyboard = resolved.length
    ? { inline_keyboard: [[{ text: `🎫 Get booking code (${resolved.length})`, callback_data: `bk:${storeSlip(slip, resolved, scores)}` }]] }
    : null;

  return { text, keyboard };
}

function storeSlip(slip, resolved, scores = []) {
  const id = newSlipId();
  for (const [k, v] of pending) if (Date.now() - v.created > PENDING_TTL_MS) pending.delete(k);
  // M5: per-leg metadata so every booked code joins the results feed
  const legMeta = resolved.map((l) => {
    const i = slip.legs.indexOf(l);
    const s = scores[i] || null;
    return {
      eventId: l.eventId,
      home: l.home,
      away: l.away,
      kickoff: l.kickoff,
      marketId: l.marketId,
      outcomeId: l.outcomeId,
      ...(l.specifier ? { specifier: l.specifier } : {}),
      pick: l.pick || null,
      pickLabel: l.pickLabel,
      odds: l.odds,
      family: s ? s.family : null,
      modelP: s && s.modelP != null ? s.modelP : null,
      fairP: s && s.fairP != null ? s.fairP : null,
    };
  });
  pending.set(id, {
    selections: resolved.map((l) => ({
      eventId: l.eventId,
      marketId: l.marketId,
      outcomeId: l.outcomeId,
      ...(l.specifier ? { specifier: l.specifier } : {}),
    })),
    legs: legMeta,
    region: REGION,
    n: resolved.length,
    odds: slip.combinedOdds ? slip.combinedOdds.toFixed(2) : '—',
    created: Date.now(),
  });
  return id;
}

async function onSlip(rawText, chatId, tg, skipCooldown = false) {
  const text = String(rawText || '').trim();
  if (text.length < 3) {
    return tg.sendMessage(chatId, 'Send me your games, e.g.\n<code>Inter win\nInter vs Lazio over 2.5</code>', { parse_mode: 'HTML' });
  }
  if (text.length > 4000) return tg.sendMessage(chatId, 'Too long — max 4000 characters.');
  if (!skipCooldown && !cooldown(chatId)) return;

  await tg.typing(chatId);

  let slip;
  let events = null;
  try {
    events = await getEvents(REGION);
    slip = resolveSlip(text, events);
  } catch (err) {
    console.error('parse upstream:', err.message);
    slip = resolveSlip(text, null);
    slip.upstreamError = err.friendly || 'Live data unavailable right now.';
  }

  const { text: msg, keyboard } = composeSlip(slip, events);
  const resolved = slip.legs.filter((l) => l.status === 'resolved').length;
  if (!slip.manual && resolved === 0) {
    // M4 long-tail: let Gemini rephrase into MUGEN's slip language, retry once
    if (events && gemini.enabled()) {
      await tg.typing(chatId);
      const alt = await gemini.toSlipText({ text });
      if (alt.ok && alt.text && alt.text.trim() && alt.text.trim() !== text) {
        try {
          const slip2 = resolveSlip(alt.text, events);
          const res2 = slip2.legs.filter((l) => l.status === 'resolved').length;
          if (res2 > 0) {
            const c2 = composeSlip(slip2, events);
            return tg.sendMessage(
              chatId,
              `🧠 AI understood it — ${res2} leg${res2 === 1 ? '' : 's'} matched:\n${c2.text}`,
              c2.keyboard ? { reply_markup: c2.keyboard } : {}
            );
          }
        } catch (e) {
          console.error('gemini long-tail retry failed:', e.message);
        }
      }
    }
    await tg.sendMessage(chatId, `${msg}\n\n💡 Tip: check team spellings, or add the opponent (<code>TeamA vs TeamB</code>).`, { parse_mode: 'HTML' });
    return;
  }
  await tg.sendMessage(chatId, msg, keyboard ? { reply_markup: keyboard } : {});
}

// ============================================================
//  booking button (shared by /slip, /build, /swap)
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
    // M5: auto-track every booked code into the results feed
    if (item.legs && item.legs.length) {
      track.add({ chatId, code: data.shareCode, combined: item.odds, n: item.n, legs: item.legs });
    }
    await sendBooked(chatId, tg, data, item.n, item.odds);
  } catch (err) {
    console.error('booking failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message || 'Booking failed.')} Try again shortly.`);
  }
}

// shared "here's your code" reply
async function sendBooked(chatId, tg, data, nLegs, combinedStr, notes = []) {
  const url = String(data.shareURL || `https://www.sportybet.com/${REGION}/?shareCode=${data.shareCode}`).replace(/^http:\/\//i, 'https://');
  bookedLog.push({ n: nLegs, combined: combinedStr, ts: Date.now() });
  if (bookedLog.length > 200) bookedLog.shift();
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

function tourName(ev) {
  return (ev && ev.sport && ev.sport.category && ev.sport.category.tournament && ev.sport.category.tournament.name) || null;
}

// full leg list as self-contained atoms (header, one block per leg, tip),
// then packed into messages under Telegram's limit — a39-leg code goes out
// complete across several messages instead of truncating at18
function describeCodeAtoms(data, code) {
  const pairs = legPairs(data);
  const combined = combinedFrom(pairs);
  const atoms = [];
  let head = `🔍 <b>Code <code>${esc(code)}</code></b> — ${pairs.length} leg${pairs.length === 1 ? '' : 's'}${combined ? ` · combined <b>${combined}</b>` : ''}`;
  if (data.deadline) head += `\nexpires ${fmtKick(data.deadline)}`;
  const un = data.unavailableOutcomes || [];
  if (un.length) head += `\n⚠️ ${un.length} selection(s) currently unavailable`;
  atoms.push(head);

  pairs.forEach(({ ev, mkt, outc }, i) => {
    const teams = ev ? `<b>${esc(ev.homeTeamName)} vs ${esc(ev.awayTeamName)}</b>` : '<b>?</b>';
    const tour = tourName(ev);
    const kick = ev ? ` · ${fmtKick(ev.estimateStartTime)}` : '';
    const pick = mkt && outc ? `${esc(outc.desc)} (${esc(mkt.desc)})` : '';
    const odds = outc && outc.odds ? ` @${outc.odds}` : '';
    const block = [`${num(i)} ${teams}`];
    if (tour || kick) block.push(`<i>${esc(tour || '')}${esc(kick)}</i>`);
    if (pick) block.push(`→ ${pick}${odds}`);
    atoms.push(block.join('\n'));
  });

  atoms.push(`💡 <code>/merge A B</code> · <code>/cut ${esc(code)} 2</code> · <code>/swap ${esc(code)}</code> · <code>/build 1000</code>`);
  return atoms;
}

function packAtoms(atoms) {
  const msgs = [];
  let cur = '';
  for (const a of atoms) {
    const next = cur ? `${cur}\n\n${a}` : a;
    if (next.length > MAX_MSG && cur) { msgs.push(cur); cur = a; } else cur = next;
  }
  if (cur) msgs.push(cur);
  return msgs;
}

async function sendCodeList(chatId, tg, data, code) {
  const msgs = packAtoms(describeCodeAtoms(data, code));
  for (let i = 0; i < msgs.length; i++) {
    if (i) await tg.typing(chatId);
    await tg.sendMessage(chatId, msgs[i]);
  }
  return msgs.length;
}

async function onCode(rawArgs, chatId, tg) {
  const code = String(rawArgs || '').trim().split(/\s+/)[0] || '';
  if (!code) return tg.sendMessage(chatId, 'Usage: <code>/code ABC123</code>', { parse_mode: 'HTML' });
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  try {
    const data = await readBooking(code, { region: REGION });
    await sendCodeList(chatId, tg, data, code.toUpperCase());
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
      // picks on the same match (their own codes do it).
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
      return tg.sendMessage(chatId, 'Nothing to merge — every pick was a duplicate.');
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
//  /keep — rebuild a code keeping only the matches you name
//  (paste the match list under the command, one per line)
// ============================================================
function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function parseKeepList(listText) {
  const entries = [];
  let cur = null;
  for (const raw of String(listText || '').split(/\n+/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(/^[0-9][️⃣.)\-\s]*/, '').replace(/^[🎯📄📅📊✅⚡→]+\s*/, '');
    if (!line) continue;
    const m = line.match(/^(.+?)\s+vs\s+(.+)$/i);
    if (m && m[1].trim().length >= 3 && m[2].trim().length >= 2 && !/@\d/.test(m[1])) {
      const away = m[2]
        .replace(/\s*[·\-–—]\s*\d{1,2}[:.]\d{2}.*$/, '') // " · 9:00 pm"
        .replace(/\s+[·\-–—]\s+.*$/, '')                  // " · League" / " - context"
        .replace(/\s+@\d[\d.]*.*$/, '')                   // " @1.47"
        .trim();
      cur = { home: m[1].trim(), away, hint: '' };
      if (away) entries.push(cur);
      continue;
    }
    // pick lines ("🎯 … @1.47" or "→ …") attach to the match above
    if (cur && (/@\d/.test(line) || /^[→🎯]/.test(line))) {
      cur.hint = line.replace(/^[→🎯]\s*/, '').replace(/@\d[\d.]*/g, '').replace(/\s+/g, ' ').trim();
    }
  }
  return entries.filter((e) => e.home && e.away);
}

function matchKeepEntries(pairs, entries) {
  const keepIdx = new Set();
  const unmatched = [];
  const same = (x, y) => x === y || (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)));
  const STOP = new Set(['the', 'and', 'for', 'with', 'fc', 'sc', 'cf']);
  for (const en of entries) {
    const nh = normName(en.home);
    const na = normName(en.away);
    let hits = [];
    pairs.forEach((p, i) => {
      if (!p.ev) return;
      if (same(normName(p.ev.homeTeamName), nh) && same(normName(p.ev.awayTeamName), na)) hits.push(i);
    });
    if (!hits.length) { unmatched.push(`${en.home} vs ${en.away}`); continue; }
    if (en.hint) {
      const toks = en.hint.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t));
      const scoreOf = (i) => {
        const p = pairs[i];
        const hay = `${(p.outc && p.outc.desc) || ''} ${(p.mkt && p.mkt.desc) || ''}`.toLowerCase();
        return toks.filter((t) => hay.includes(t)).length;
      };
      const scored = hits.map((i) => ({ i, s: scoreOf(i) })).sort((a, b) => b.s - a.s);
      // a real pick hint → keep only the best-matching legs; a shorthand the
      // model can't read (e.g. "12") falls back to all legs of that match
      if (scored[0].s > 0) hits = scored.filter((x) => x.s === scored[0].s).map((x) => x.i);
    }
    hits.forEach((i) => keepIdx.add(i));
  }
  return { keepIdx, unmatched };
}

async function onKeep(rawArgs, chatId, tg) {
  const text = String(rawArgs || '').trim();
  const m = text.match(/^([A-Za-z0-9]{6})\b([\s\S]*)$/);
  const usage = 'Usage: <code>/keep ABC123</code> then your match list underneath, e.g.\n<code>/keep ABC123\nAston Villa vs PSG\nBarcelona vs Man City</code>\nAdd the pick line too when a match has several legs in the code.';
  if (!m || !m[2].trim()) return tg.sendMessage(chatId, usage, { parse_mode: 'HTML' });
  const code = m[1].toUpperCase();
  const listText = m[2].trim();
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);

  try {
    const data = await readBooking(code, { region: REGION });
    const pairs = legPairs(data);
    if (!pairs.length) return tg.sendMessage(chatId, 'That code has no legs.');
    const entries = parseKeepList(listText);
    if (!entries.length) {
      return tg.sendMessage(chatId, 'I couldn\'t find any "Team vs Team" lines in your list — paste them one per line under the command.');
    }
    const { keepIdx, unmatched } = matchKeepEntries(pairs, entries);
    if (!keepIdx.size) {
      return tg.sendMessage(chatId, `None of those matches are in <code>${esc(code)}</code> — check the names against <code>/code ${esc(code)}</code>.`, { parse_mode: 'HTML' });
    }
    const keptPairs = pairs.filter((_, i) => keepIdx.has(i));
    const sels = keptPairs.map((p) => p.sel);
    await gateBooking();
    const fresh = await createBooking(sels, { region: REGION });
    if (!fresh.shareCode) throw new Error('No booking code returned.');
    const dropped = pairs.length - sels.length;
    const notes = [
      `kept ${sels.length} of ${pairs.length} legs from ${code}${unmatched.length ? ` · ⚠️ not in code: ${unmatched.join('; ')}` : ''}`,
      ...(dropped ? [`dropped ${dropped} leg${dropped === 1 ? '' : 's'}`] : []),
    ];
    await sendBooked(chatId, tg, fresh, sels.length, null, notes);
  } catch (err) {
    console.error('keep failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  bare booking code(s) pasted alone — "XNFBFF" or a whole batch
// ============================================================
async function onBareCodes(tokens, chatId, tg) {
  const uniq = [...new Set(tokens.map((t) => t.toUpperCase()))];
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  const ok = [];
  const failed = [];
  for (const code of uniq) {
    try {
      ok.push({ code, data: await readBooking(code, { region: REGION }) });
    } catch (e) {
      failed.push(code);
    }
  }
  for (const { code, data } of ok) {
    await sendCodeList(chatId, tg, data, code);
  }
  if (failed.length && !ok.length) {
    // not booking codes after all — treat as slip text (a6-letter word, etc.)
    return onSlip(tokens.join(' '), chatId, tg, true);
  }
  if (failed.length) {
    await tg.sendMessage(chatId, `⚠️ couldn't read: ${failed.join(', ')}`);
  }
}

// ============================================================
//  /build — model-ranked slip hitting a target combined odds
// ============================================================
async function onBuild(rawArgs, chatId, tg) {
  const rawTokens = String(rawArgs || '').trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
  const win = rawTokens.find((t) => WIN_WORDS.includes(t)) || null;
  const numTokens = rawTokens.filter((t) => /^\d+(\.\d+)?$/.test(t));
  // "N games" mode: /build 10 games today — number of games instead of odds target
  const countMode = rawTokens.some((t) => ['games', 'legs', 'matches', 'fixtures'].includes(t));
  const nGames = countMode ? parseInt(numTokens[0], 10) : null;
  const target = countMode ? Infinity : parseFloat(numTokens[0]);
  const maxLegs = countMode ? null : parseInt(numTokens[1], 10);
  if (countMode) {
    if (!Number.isFinite(nGames) || nGames < 2 || nGames > MAX_LEGS) {
      return tg.sendMessage(chatId, 'Games must be between 2 and 50, e.g. <code>/build 10 games today</code>', { parse_mode: 'HTML' });
    }
  } else if (!Number.isFinite(target) || target < 1.05 || target > 100000) {
    return tg.sendMessage(chatId,
      'Usage: <code>/build 1000</code> — target combined odds\n' +
      'games mode: <code>/build 10 games today</code> — N best games instead of an odds target\n' +
      'window: <code>/build 50 today</code> · <code>/build 100 tomorrow</code> · <code>/build 20 tonight</code> · <code>/build 300 week</code>\n' +
      'cap legs: <code>/build 50 8</code> (target 50, max 8 legs)',
      { parse_mode: 'HTML' });
  }
  if (!countMode && Number.isFinite(maxLegs) && (maxLegs < 2 || maxLegs > MAX_LEGS)) {
    return tg.sendMessage(chatId, 'Legs must be between 2 and 50.');
  }
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  const say = (m) => tg.sendMessage(chatId, m).catch(() => {});

  try {
    await say('📅 Fetching upcoming matches on SportyBet…');
    const events = await getEvents(REGION);

    // date window: today / tomorrow / tonight (until 02:00) / week (7 days)
    let pool = events;
    if (win) {
      const range = windowRange(win);
      pool = events.filter((e) => {
        const t = Number(e.estimateStartTime);
        return Number.isFinite(t) && t >= range[0] && t < range[1];
      });
      if (!pool.length) {
        return tg.sendMessage(chatId,
          `No upcoming games ${win === 'week' ? 'in the next7 days' : win === 'tonight' ? 'tonight' : `on ${win}`} — try another window (today / tomorrow / tonight / week).`);
      }
    }

    await say(`📅 ${pool.length} match${pool.length === 1 ? '' : 'es'} in window${win ? ` (${win})` : ''} · 📊 stats attached: ${pool.filter((e) => e.stats).length} · 🎯 scoring markets…`);
    const cands = model.buildCandidates(pool);
    if (!cands.length) {
      return tg.sendMessage(chatId, `No suitable fixtures found${win ? ` for ${win}` : ''} — try${win ? ' a different window or' : ''} again later.`);
    }

    await say(`🎯 ${cands.length} qualified pick${cands.length === 1 ? '' : 's'} — 🏗️ building slip…`);
    // compose to target: one pick per match, market-family variety,
    // tournament spread, closest landing above the target
    // (count mode: target=Infinity, cap=nGames → exactly N best games)
    const { chosen, product, reached } = model.composeToTarget(cands, target, countMode ? nGames : maxLegs || MAX_LEGS);
    if (!chosen.length) return tg.sendMessage(chatId, 'Could not compose a slip from current fixtures.');

    // transparency: name the strongest qualified picks the composer walked
    // past (target builds only — count mode asks for exactly N by design)
    const chosenKeys = new Set(chosen.map((c) => `${c.ev.eventId}|${c.p.marketId}|${c.p.outcomeId}`));
    const leftOut = countMode ? [] : cands
      .filter((c) => !chosenKeys.has(`${c.ev.eventId}|${c.p.marketId}|${c.p.outcomeId}`))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const noEdgeNote = cands[0].score <= 0.005;

    // every non-obvious market gets its name in front of the outcome —
    // "No" alone means nothing; "BTTS · No" is a bet you can read
    const MARKET_PREFIX = {
      16: 'Asian handicap', 29: 'BTTS', 45: 'Correct score', 15: 'Winning margin',
      31: 'Home clean sheet', 32: 'Away clean sheet',
      19: 'Home team total', 20: 'Away team total', 21: 'Exact goals', 25: 'Goal range',
      30: 'Teams to score', 27: 'Home odd/even', 28: 'Away odd/even',
      33: 'Win to nil', 34: 'Win to nil',
      35: '1X2 & BTTS', 37: '1X2 & O/U', 546: 'Double chance & BTTS', 547: 'Double chance & O/U',
      854: 'Team or O/U', 855: 'Team or O/U', 856: 'Team or O/U', 857: 'Team or O/U',
      858: 'Team or O/U', 859: 'Team or O/U', 860: 'Team or BTTS', 861: 'Team or BTTS', 862: 'Team or BTTS',
      166: 'Corners', 162: 'Corners 1X2', 800063: 'Cards',
      26: 'Odd/Even', 36: 'O/U & BTTS', 10: 'Double chance',
    };
    const legs = chosen.map((c) => {
      const { ev, p } = c;
      let pickLabel;
      if (p.family === 'ANCHOR' && String(p.marketId) === '11') {
        pickLabel = `Draw no bet · ${/^home$/i.test(p.outcomeDesc) ? ev.homeTeamName : ev.awayTeamName}`;
      } else if (p.family === 'ANCHOR') {
        if (/^home$/i.test(p.outcomeDesc)) pickLabel = `${ev.homeTeamName} to win`;
        else if (/^away$/i.test(p.outcomeDesc)) pickLabel = `${ev.awayTeamName} to win`;
        else pickLabel = p.outcomeDesc; // Draw, Home or Draw, etc.
      } else if (['854', '855', '856', '857', '858', '859', '860', '861', '862'].includes(String(p.marketId))) {
        // "Home Team or Over 2.5 · Yes" — the term lives in the market desc,
        // outcome alone (Yes/No) would be unreadable
        pickLabel = `${p.marketDesc} · ${p.outcomeDesc}`;
      } else {
        const pref = MARKET_PREFIX[String(p.marketId)];
        pickLabel = pref ? `${pref} · ${p.outcomeDesc}` : p.outcomeDesc;
      }
      return {
        status: 'resolved',
        eventId: ev.eventId,
        home: ev.homeTeamName,
        away: ev.awayTeamName,
        kickoff: ev.estimateStartTime,
        tournament: ev.tournament,
        marketId: p.marketId,
        outcomeId: p.outcomeId,
        specifier: p.specifier,
        pick: track.pickFromModel(p),
        pickLabel,
        odds: p.odds,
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

    const { text, keyboard } = composeSlip(slip, events);
    const kicks = legs.map((l) => Number(l.kickoff)).filter(Number.isFinite).sort((a, b) => a - b);
    const span = kicks.length
      ? `🗓 ${esc(fmtKick(kicks[0]))} → ${esc(fmtKick(kicks[kicks.length - 1]))}\n`
      : '';
    const note = noEdgeNote ? `⚠️ no positive edges in window — built from strongest fair picks\n` : '';
    // when the odds target can't be reached, say WHY and offer the right move
    let best = '';
    if (!countMode && !reached) {
      best = ` ⚠️ best effort ${round2(product)} — only ${chosen.length} qualified game${chosen.length === 1 ? '' : 's'} in this window${win ? ` (${win})` : ''}, and ${target} isn't reachable from ${chosen.length} leg${chosen.length === 1 ? '' : 's'}.\n`
        + `💡 Try <code>/build ${chosen.length} games${win ? ` ${win}` : ''}</code> for an exact count, or widen the window (<code>week</code>).\n`;
    }
    const header = countMode
      ? `🎲 <b>MUGEN build</b> — ${chosen.length}${chosen.length === nGames ? '' : `/${nGames}`} games${win ? ` · ${win}` : ''}${chosen.length < nGames ? ' ⚠️ not enough qualified games in this window' : ''}\n${span}${note}\n`
      : `🤖 <b>MUGEN build</b> — target ≥ ${target}${win ? ` · ${win}` : ''}\n${span}${note}${best}\n`;
    const leftLine = leftOut.length
      ? '\n' + leftOut.map((c) => `🔎 Left out: ${esc(c.ev.homeTeamName)} vs ${esc(c.ev.awayTeamName)} — ${esc(c.p.marketDesc)} · ${esc(c.p.outcomeDesc)} @${round2(c.p.odds)}`).join('\n')
      : '';
    await tg.sendMessage(chatId, header + text + leftLine, keyboard ? { reply_markup: keyboard } : {});
  } catch (err) {
    console.error('build failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  /swap — score every leg, replace the worst, show the math
// ============================================================
function pairToLeg({ sel, ev, mkt, outc }) {
  return {
    status: 'resolved',
    eventId: sel.eventId,
    home: ev ? ev.homeTeamName : '?',
    away: ev ? ev.awayTeamName : '?',
    kickoff: ev ? ev.estimateStartTime : null,
    tournament: ev ? tourName(ev) || ev.tournament : null,
    marketId: sel.marketId,
    outcomeId: sel.outcomeId,
    specifier: sel.specifier || null,
    pick: track.pickFromModel({ marketId: sel.marketId, outcomeDesc: outc ? outc.desc : '', specifier: sel.specifier }),
    pickLabel: outc ? outc.desc : (mkt ? mkt.desc : '?'),
    odds: outc ? parseFloat(outc.odds) : null,
    displayOdds: null,
  };
}

async function onSwap(rawArgs, chatId, tg) {
  const code = String(rawArgs || '').trim().split(/\s+/)[0] || '';
  if (!code) return tg.sendMessage(chatId, 'Usage: <code>/swap ABC123</code>', { parse_mode: 'HTML' });
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);

  try {
    const data = await readBooking(code, { region: REGION });
    const events = await getEvents(REGION);
    const pairs = legPairs(data);
    if (!pairs.length) return tg.sendMessage(chatId, 'That code has no legs.');

    const legs = pairs.map(pairToLeg);
    const scores = model.scoreSlipLegs(legs, events);
    const center = model.boardCenter(events);
    const evById = new Map(events.map((e) => [e.eventId, e]));
    const slipEvents = new Set(legs.map((l) => l.eventId));

    // score summary (visible math)
    const lines = [];
    lines.push(`🔁 <b>Swap analysis</b> — <code>${esc(code.toUpperCase())}</code>`);
    lines.push('');
    let scorable = 0;
    legs.forEach((l, i) => {
      const s = scores[i];
      const tag = num(i) + ` ${esc(l.pickLabel)} @${l.odds} — `;
      if (!s) {
        lines.push(tag + `<i>not in current fixtures (started?) — can't score</i>`);
      } else {
        scorable++;
        if (s.family === 'ANCHOR') {
          lines.push(tag + `<i>fair by anchor (edge0.0pp)</i>`);
        } else {
          const rel = Math.abs(s.bias - center);
          const tension = rel >= 0.04 ? ` · event tension ${pp(s.bias - center)}` : '';
          lines.push(tag + `${pp(s.edge)}${tension} · model ${(s.modelP * 100).toFixed(1)}% vs fair ${(s.fairP * 100).toFixed(1)}% · EV ${pct(s.evPct)}`);
        }
      }
    });

    // pick the swap target: worst bias-adjusted edge; if all fair →
    // weakest-conviction anchor
    let targetIdx = -1, targetScore = null, worstEdge = Infinity;
    legs.forEach((l, i) => {
      const s = scores[i];
      if (!s) return;
      if (s.family !== 'ANCHOR' && s.edgeAdj < worstEdge) { worstEdge = s.edgeAdj; targetIdx = i; targetScore = s; }
    });
    let needEdge;
    if (targetIdx >= 0) {
      needEdge = Math.max(0.005, worstEdge + 0.02);
    } else {
      // all anchors / fair: target the weakest conviction anchor
      let worstConv = Infinity;
      legs.forEach((l, i) => {
        const s = scores[i];
        if (s && s.family === 'ANCHOR' && s.modelP < worstConv) { worstConv = s.modelP; targetIdx = i; targetScore = s; }
      });
      needEdge = 0.02;
    }
    if (targetIdx < 0) {
      return tg.sendMessage(chatId, lines.join('\n') + '\n\n⚠️ Not enough data to score this slip (matches may have started).');
    }

    // search replacements: same family first, any family second.
    // Only trust events without extreme anchor-tension.
    const orig = legs[targetIdx];
    const origOdds = orig.odds || 2;
    const search = (sameFamilyOnly) => {
      let best = null;
      for (const ev of events) {
        if (slipEvents.has(ev.eventId)) continue;
        const sc = model.scoreEvent(ev);
        if (Math.abs((sc.bias || 0) - center) > 0.05) continue; // level untrusted → EV untrusted
        for (const p of sc.picks) {
          if (p.family === 'ANCHOR') continue; // replacements must carry edge potential
          if (sameFamilyOnly && targetScore && p.family !== targetScore.family) continue;
          if (p.odds < origOdds * 0.7 || p.odds > origOdds * 1.45) continue;
          if (p.edgeAdj < needEdge) continue;
          if (p.evPct < 0.02) continue; // model's own EV must clear +2%
          if (!best || p.edgeAdj > best.p.edgeAdj || (p.edgeAdj === best.p.edgeAdj && p.evPct > best.p.evPct)) {
            best = { ev, p };
          }
        }
      }
      return best;
    };
    const replacement = search(true) || search(false);

    if (!replacement) {
      lines.push('');
      lines.push(`🛡️ <b>No swap worth making.</b> Weakest leg is only ${targetScore && targetScore.family !== 'ANCHOR' ? pp(targetScore.edgeAdj) : 'fair'} off — no replacement clears +${(needEdge * 100).toFixed(1)}pp with positive EV. Not forcing it.`);
      return tg.sendMessage(chatId, lines.join('\n'));
    }

    // build the swapped slip preview
    const newLegs = legs.slice();
    const { ev: rev, p: rp } = replacement;
    let rLabel;
    if (rp.family === 'ANCHOR') rLabel = rp.outcomeDesc;
    else rLabel = rp.outcomeDesc;
    newLegs[targetIdx] = {
      status: 'resolved',
      eventId: rev.eventId,
      home: rev.homeTeamName,
      away: rev.awayTeamName,
      kickoff: rev.estimateStartTime,
      tournament: rev.tournament,
      marketId: rp.marketId,
      outcomeId: rp.outcomeId,
      specifier: rp.specifier,
      pick: track.pickFromModel(rp),
      pickLabel: rLabel,
      odds: rp.odds,
      displayOdds: null,
    };
    const combined = round2(newLegs.reduce((a, l) => a * (l.odds || 1), 1));
    const oldCombined = round2(legs.reduce((a, l) => a * (l.odds || 1), 1));
    const newSlip = { legs: newLegs, combinedOdds: combined, resolvedCount: newLegs.length, totalCount: newLegs.length, manual: false };

    lines.push('');
    lines.push(`<b>Proposed swap</b> (leg ${targetIdx + 1}):`);
    lines.push(`❌ OUT: ${esc(orig.home)} vs ${esc(orig.away)} → ${esc(orig.pickLabel)} @${orig.odds} <i>(${targetScore && targetScore.family !== 'ANCHOR' ? pp(targetScore.edge) + ' edge' : 'fair, weakest conviction'})</i>`);
    lines.push(`✅ IN: ${esc(rev.homeTeamName)} vs ${esc(rev.awayTeamName)} → ${esc(rLabel)} @${rp.odds} <i>(${pp(rp.edge)} edge · EV ${pct(rp.evPct)})</i>`);
    lines.push(`Combined: ${oldCombined} → <b>${combined}</b>`);
    lines.push('');

    const { text, keyboard } = composeSlip(newSlip, events);
    await tg.sendMessage(chatId, lines.join('\n') + '\n' + text, keyboard ? { reply_markup: keyboard } : {});
  } catch (err) {
    console.error('swap failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

// ============================================================
//  /stats — model health + board edges (honest about limits)
// ============================================================
// ============================================================
//  /track — M5 results feed: settle finished legs + honest stats
// ============================================================
async function onTrack(chatId, tg) {
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  try {
    const before = track.forChat(chatId);
    if (!before.length) {
      return tg.sendMessage(
        chatId,
        '📈 <b>Nothing tracked yet.</b>\nEvery code you book with me is tracked automatically — book one, then come back once matches finish.',
        { parse_mode: 'HTML' }
      );
    }
    await track.settleChat(chatId, getEventBrief, stats.fixtureStats);
    const s = track.summarize(track.forChat(chatId));

    const lines = [
      `📈 <b>Your results feed</b> — ${s.slips} slip${s.slips === 1 ? '' : 's'} tracked · ${s.total} leg${s.total === 1 ? '' : 's'}`,
    ];
    if (s.settled) {
      lines.push(`settled: <b>${s.won} ✅</b> · <b>${s.lost} ❌</b> · ${s.push} ↔️ push · ${s.pending} pending`);
      if (s.hitRate != null) lines.push(`hit-rate: <b>${(s.hitRate * 100).toFixed(1)}%</b> (${s.won} of ${s.won + s.lost} decided)`);
      lines.push(`flat-stake P/L: <b>${s.pnl >= 0 ? '+' : ''}${s.pnl.toFixed(2)}u</b> (every leg = 1 unit)`);
      if (s.calWon != null && s.calLost != null) {
        lines.push(`calibration: model said <b>${(s.calWon * 100).toFixed(1)}%</b> on winners vs <b>${(s.calLost * 100).toFixed(1)}%</b> on losers`);
      }
      const famLines = Object.entries(s.byFam)
        .sort((a, b) => b[1].settled - a[1].settled)
        .map(([f, v]) => `• ${f}: ${v.won}/${v.settled}`);
      if (famLines.length) lines.push('', ...famLines);
      lines.push(
        '',
        s.settled < 50
          ? `<i>sample: ${s.settled}/50 legs — small samples swing hard. No guarantees; the honest verdict needs 50+ settled legs.</i>`
          : `<i>${s.settled} settled legs — the sample is getting meaningful. Still no guarantees.</i>`
      );
    } else {
      lines.push(`all <b>${s.total}</b> legs pending — results settle by themselves when matches finish. Run /track again later.`);
    }
    await tg.sendMessage(chatId, lines.join('\n'));
  } catch (err) {
    console.error('track failed:', err.message);
    await tg.sendMessage(chatId, `⚠️ ${esc(err.friendly || err.message)}`);
  }
}

async function onStats(chatId, tg) {
  if (!cooldown(chatId)) return;
  await tg.typing(chatId);
  try {
    const events = await getEvents(REGION);
    const scan = model.scanBoard(events);

    const FAM_LABEL = { OU: 'Over/Under', ODDEVEN: 'Odd/Even', COMBO: 'O/U + GG', ANCHOR: '1X2 family' };
    const marginLines = Object.entries(scan.margins)
      .sort((a, b) => a[1] - b[1])
      .map(([fam, m]) => `• ${FAM_LABEL[fam] || fam}: ${(m * 100).toFixed(1)}%`);

    const lines = [];
    lines.push(`📊 <b>MUGEN stats</b> — rolling session`);
    lines.push(`model: NB goals (anchored on 1X2) · board: ${scan.events} events · fitted: ${scan.modeled}${scan.modeled ? ` (${((scan.fitOk / scan.modeled) * 100).toFixed(0)}% tight fit)` : ''}`);
    lines.push(`totals level: model sits ${pp(scan.center)} vs market (board median); edges listed only from events within ±5pp of that`);
    if (scan.tensionCount) {
      lines.push(`⚠️ ${scan.tensionCount} event(s) with extreme anchor-vs-totals tension — excluded (model unsure, won't fake it)`);
    }
    lines.push('', `<b>bookmaker take (avg margin)</b>:`);
    lines.push(...marginLines.slice(0, 6));
    lines.push('', `<b>best edges on the board right now</b> (${scan.positiveCount} picks · line-dev ≥0.5pp, EV ≥2%, model ≥15%):`);
    if (!scan.top.length) {
      lines.push(`none — market is consistent with itself today. Confidence gate: nothing to hunt.`);
    }
    scan.top.forEach(({ ev, p }, i) => {
      lines.push(`${num(i)} ${esc(ev.homeTeamName)} vs ${esc(ev.awayTeamName)} → ${esc(p.outcomeDesc)} @${p.odds}`);
      lines.push(`   <i>model ${(p.modelP * 100).toFixed(1)}% vs fair ${(p.fairP * 100).toFixed(1)}% → ${pp(p.edge)} · EV ${pct(p.evPct)}</i>`);
    });
    lines.push('', `<b>this session</b>: ${bookedLog.length} code${bookedLog.length === 1 ? '' : 's'} booked`);
    if (bookedLog.length) {
      const avgC = bookedLog.reduce((a, b) => a + (parseFloat(b.combined) || 0), 0) / bookedLog.length;
      lines.push(`avg combined odds: ${avgC.toFixed(1)} · avg legs: ${(bookedLog.reduce((a, b) => a + b.n, 0) / bookedLog.length).toFixed(1)}`);
    }
    lines.push('', `<i>⚠️ hit-rate: pending results feed (M5). Edges above are model-vs-market disagreements, not guarantees — sample size must come first.</i>`);

    let text = lines.join('\n');
    if (text.length > MAX_MSG) text = text.slice(0, MAX_MSG - 20) + '\n…';
    await tg.sendMessage(chatId, text);
  } catch (err) {
    console.error('stats failed:', err.message);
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
    return onPhoto(msg, tg);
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
      case '/ask': {
        if (!args) {
          return tg.sendMessage(chatId, 'Ask me anything, e.g.\n<code>/ask which pick has the best edge today?</code>', { parse_mode: 'HTML' });
        }
        if (!gemini.enabled()) return tg.sendMessage(chatId, aiFailReason('no-key'));
        if (!cooldown(chatId)) return;
        await tg.typing(chatId);
        let context = '(live board unavailable right now)';
        try {
          const events = await getEvents(REGION);
          const scan = model.scanBoard(events);
          context = [
            `board: ${scan.events} events · model total level ${pp(scan.center)} vs market · tension-flagged: ${scan.tensionCount || 0}`,
            `avg margins: ${Object.entries(scan.margins).map(([f, m]) => `${f} ${(m * 100).toFixed(1)}%`).join(', ')}`,
            'top edges:',
            ...scan.top.slice(0, 5).map(({ ev, p }) =>
              `- ${ev.homeTeamName} vs ${ev.awayTeamName} → ${p.outcomeDesc} @${p.odds} | model ${(p.modelP * 100).toFixed(1)}% vs fair ${(p.fairP * 100).toFixed(1)}%, edge ${pp(p.edge)}, EV ${pct(p.evPct)}`)
          ].join('\n');
        } catch (e) {
          console.error('ask context failed:', e.message);
        }
        const r = await gemini.ask(args, context);
        if (!r.ok) {
          console.error('gemini ask failed:', r.reason);
          return tg.sendMessage(chatId, aiFailReason(r.reason));
        }
        return tg.sendMessage(chatId, `🧠 ${r.text}`);
      }
      case '/slip':
        return onSlip(args || (msg.reply_to_message && msg.reply_to_message.text) || '', chatId, tg);
      case '/code':
        return onCode(args, chatId, tg);
      case '/merge':
        return onMerge(args, chatId, tg);
      case '/cut':
        return onCut(args, chatId, tg);
      case '/keep':
        return onKeep(args, chatId, tg);
      case '/build':
        return onBuild(args, chatId, tg);
      case '/swap':
        return onSwap(args, chatId, tg);
      case '/stats':
        return onStats(chatId, tg);
      case '/track':
        return onTrack(chatId, tg);
      default:
        return tg.sendMessage(chatId, 'Unknown command — try /help');
    }
  }

  // bare booking code(s) pasted alone — "XNFBFF" or a whole batch of them
  const bareToks = text.split(/\s+/);
  if (bareToks.length <= 20 && bareToks.every((t) => /^[A-Z0-9]{6}$/i.test(t))) {
    return onBareCodes(bareToks, chatId, tg);
  }

  // plain text = build a slip
  return onSlip(text, chatId, tg);
}

module.exports = { handleUpdate, warmup };

// Pre-fill fixtures + model fits (retried at boot until the
// upstream rate-limit cools down) so first commands answer instantly.
async function warmup() {
  const events = await getEvents(REGION);
  let fitted = 0;
  for (const ev of events) {
    const sc = model.scoreEvent(ev);
    if (sc.lh != null) fitted++;
  }
  console.log(`🔥 fixtures warmed: ${events.length} events · model fitted: ${fitted}`);
  return events;
}

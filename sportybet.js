// ============================================================
//  sportybet.js — the only place that talks to SportyBet.
//  Undocumented public web endpoints (the ones their own site
//  uses). Anonymous, non-staking: we only READ fixtures and
//  create share/booking codes. We never log in, never touch
//  money, never place bets.
//  If SportyBet ever changes these, only THIS file needs fixing.
// ============================================================
'use strict';

const BASE = 'https://www.sportybet.com';
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

// Markets we pull. Verified live: 1=1X2, 18=Over/Under, 10=Double
// Chance, 11=Draw No Bet, 14=Handicap, 26=Odd/Even, 36=OU+BTTS, 60100=2UP
const MARKET_IDS = '1,18,10,11,26,36,14,60100,29,16,45,15,31,32,19,20,21,25,30,27,28,33,34,35,37,546,547,854,855,856,857,858,859,860,861,862,166,162,800063';

const REGIONS = ['ng', 'gh', 'ke', 'tz', 'ug', 'zm'];

function headers(region) {
  return {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-NG,en;q=0.9',
    'Current-Country': region.toUpperCase(),
    Origin: BASE,
    Referer: `${BASE}/${region}/`,
    'User-Agent': UA,
  };
}

function upstreamError(status, message) {
  const err = new Error(message || `SportyBet responded ${status}`);
  err.upstreamStatus = status;
  err.friendly =
    status === 403 || status === 451
      ? 'SportyBet is blocking requests from this server region right now. Try again in a few minutes.'
      : status === 429
        ? 'Too many requests to SportyBet — slow down a moment and retry.'
        : 'SportyBet is not responding right now. Try again shortly.';
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Read fixtures (upcoming football, all pages) ----
// The CDN blips occasionally (5xx / resets), so each page GET
// retries with a short backoff before we give up and degrade.
async function fetchPageWithRetry(url, opts, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.ok) {
        const json = await res.json(); // throws if body isn't JSON
        if (json.bizCode === 10000) return json;
        lastErr = upstreamError(200, json.message || 'Upstream data error');
      } else {
        lastErr = upstreamError(res.status);
        // hard block won't fix itself in a second — stop early
        if (res.status === 403 || res.status === 451) break;
      }
    } catch (err) {
      if (err.upstreamStatus) {
        lastErr = err; // already classified (incl. bad JSON via bizCode path)
        // Rate-limit message: retrying immediately makes it WORSE — stop.
        if (/rate limit|too many/i.test(err.message || '')) break;
      } else {
        lastErr = upstreamError(503, err.message);
        lastErr.friendly = 'Could not reach SportyBet — check your connection and try again.';
      }
    }
    if (i < attempts - 1) await sleep(700 * (i + 1));
  }
  throw lastErr;
}

async function fetchFixtures({ region = 'ng', timelineHours = 168, pageSize = 100, maxPages = 6 } = {}) {
  const events = [];
  let total = Infinity;

  for (let pageNum = 1; pageNum <= maxPages && events.length < total; pageNum++) {
    const qs = new URLSearchParams({
      sportId: 'sr:sport:1',
      marketId: MARKET_IDS,
      pageSize: String(pageSize),
      pageNum: String(pageNum),
      todayGames: 'false',
      timeline: String(timelineHours),
      _t: String(Date.now()),
    });
    const json = await fetchPageWithRetry(`${BASE}/api/${region}/factsCenter/pcUpcomingEvents?${qs}`, {
      headers: headers(region),
      signal: AbortSignal.timeout(20000),
    });

    const data = json.data || {};
    total = data.totalNum ?? events.length;
    const tours = data.tournaments || [];
    for (const t of tours) {
      for (const ev of t.events || []) {
        events.push({ ...ev, tournament: t.name, categoryName: t.categoryName || '' });
      }
    }
    if (!tours.length || !events.length) break;
    if (events.length < total && pageNum < maxPages) await sleep(250);
  }
  return events;
}

// ---- Create a booking code (anonymous, non-staking) ----
async function createBooking(selections, { region = 'ng' } = {}) {
  const res = await fetch(`${BASE}/api/${region}/orders/share`, {
    method: 'POST',
    headers: { ...headers(region), 'Content-Type': 'application/json' },
    body: JSON.stringify({ selections }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw upstreamError(res.status);

  const json = await res.json();
  if (json.bizCode !== 10000) {
    const err = new Error(json.message || 'SportyBet rejected these selections.');
    err.upstreamStatus = 200;
    err.bizCode = json.bizCode;
    err.friendly = 'SportyBet rejected some selections (a match may have kicked off or a market closed). Remove expired picks and try again.';
    throw err;
  }
  return json.data || {};
}

// ---- Read an existing booking code (legs + odds + rebookable ids) ----
async function readBooking(code, { region = 'ng' } = {}) {
  const clean = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(clean)) {
    const err = new Error('Invalid code format');
    err.friendly = 'Booking codes look like ABC123 — check the code.';
    err.code = 'BADCODE';
    throw err;
  }
  const res = await fetch(`${BASE}/api/${region}/orders/share/${encodeURIComponent(clean)}`, {
    headers: headers(region),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw upstreamError(res.status);

  const json = await res.json();
  if (json.bizCode !== 10000) {
    const err = new Error(json.message || 'Could not read that code.');
    err.upstreamStatus = 200;
    err.friendly =
      json.bizCode === 19001
        ? "That booking code doesn't exist or has expired."
        : json.bizCode === 19000
          ? 'Invalid booking code.'
          : 'SportyBet could not read that code right now. Try again shortly.';
    throw err;
  }
  return json.data || {};
}

// ---- M5: finished-match facts (results feed) ----
// One event's final score + status. Read-only; settles tracked legs.
async function getEventBrief(eventId, { region = 'ng' } = {}) {
  const json = await fetchPageWithRetry(
    `${BASE}/api/${region}/factsCenter/event?eventId=${encodeURIComponent(eventId)}`,
    { headers: headers(region), signal: AbortSignal.timeout(15000) },
    2 // gentle: results checks are never urgent
  );
  const d = json.data || {};
  return {
    eventId: d.eventId || eventId,
    matchStatus: d.matchStatus || '',
    setScore: d.setScore || '',
    home: d.homeTeamName || '',
    away: d.awayTeamName || '',
    estimateStartTime: d.estimateStartTime || null,
  };
}

module.exports = { fetchFixtures, createBooking, readBooking, getEventBrief, REGIONS };

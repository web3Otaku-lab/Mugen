// stats.js — corners & cards: pricing tables + settlement counts.
// Source: 5DollarFootballAPI free tier (top-5 European leagues only).
// Key lives in Render env FOOTBALL_STATS_KEY — never in code or the repo.
// Rate budget: ~13 cached calls per 6h (well inside the free 60/hour).

const BASE = 'https://api.5dollarfootballapi.com/v1';
const TTL = 6 * 3600 * 1000;

// SportyBet tournament/category → stats league id (country check beats name:
// SportyBet also lists "Ligue 1 [Tunisia]" which must NOT map to France).
const LEAGUES = [
  { id: '4160026622', country: 'England', names: ['premier league'] },
  { id: '4212821298', country: 'Spain', names: ['la liga', 'laliga'] },
  { id: '3405541143', country: 'Italy', names: ['serie a'] },
  { id: '686337048', country: 'Germany', names: ['bundesliga'] },
  { id: '3614399544', country: 'France', names: ['ligue 1'] },
];

const key = () => process.env.FOOTBALL_STATS_KEY || '';
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const num = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };

// which top-5 league (if any) an event belongs to
function leagueFor(tournament, categoryName) {
  const c = norm(categoryName);
  const t = norm(tournament);
  for (const L of LEAGUES) {
    if (c && c !== norm(L.country)) continue;
    if (L.names.some((n) => t === n || t.startsWith(n + ' ') || t.startsWith(n))) return L;
  }
  return null;
}

// cross-feed team-name match (SportyBet vs stats feed spellings)
function sameTeam(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  return x === y || (x.length > 3 && y.length > 3 && (x.includes(y) || y.includes(x)));
}

const store = new Map(); // key → { at, data }
async function getJSON(path) {
  const r = await fetch(BASE + path, {
    headers: { Authorization: `Bearer ${key()}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('stats-http-' + r.status);
  return r.json();
}
async function cached(k, fn, ttl = TTL) {
  const hit = store.get(k);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const data = await fn();
  store.set(k, { at: Date.now(), data });
  return data;
}

// European season label from a kickoff date ("2026-12-23" → "26/27")
function seasonOf(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date();
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1; // 1-based
  const yy = String(y % 100).padStart(2, '0');
  if (m >= 7) return `${yy}/${String((y + 1) % 100).padStart(2, '0')}`;
  return `${String((y - 1) % 100).padStart(2, '0')}/${yy}`;
}

// ---- pricing input: attach per-team corner/card rates to each event ----
// ev.stats = { cH, cA, kH, kA } (expected counts per side, blended
// own-average vs opponent-concession) — model.js reads it via fit.st.
async function attachStats(events) {
  if (!key() || !events || !events.length) return 0;
  let n = 0;
  const byLeague = new Map();
  for (const ev of events) {
    const L = leagueFor(ev.tournament, ev.categoryName);
    if (L) {
      if (!byLeague.has(L.id)) byLeague.set(L.id, []);
      byLeague.get(L.id).push(ev);
    }
  }
  for (const [lid, evs] of byLeague) {
    try {
      const tables = await cached(`tables|${lid}`, async () => {
        const [corner, card] = await Promise.all([
          getJSON(`/standings?league=${lid}&type=corner`),
          getJSON(`/standings?league=${lid}&type=card`),
        ]);
        return {
          corner: (corner.data && corner.data.table) || [],
          card: (card.data && card.data.table) || [],
        };
      });
      const row = (rows, name) => rows.find((r) => sameTeam(r.team && r.team.name, name));
      for (const ev of evs) {
        const ch = row(tables.corner, ev.homeTeamName);
        const ca = row(tables.corner, ev.awayTeamName);
        const kh = row(tables.card, ev.homeTeamName);
        const ka = row(tables.card, ev.awayTeamName);
        if (!ch || !ca || !kh || !ka) continue;
        const blend = (mine, theirs) => {
          const for_ = num(mine.average_for);
          const against = mine.average_against != null ? num(mine.average_against) : for_;
          const theirFor = num(theirs.average_for);
          const theirAgainst = theirs.average_against != null ? num(theirs.average_against) : theirFor;
          return (for_ + theirAgainst + theirFor + against) / 4;
        };
        ev.stats = {
          cH: blend(ch, ca), cA: blend(ca, ch),
          kH: blend(kh, ka), kA: blend(ka, kh),
        };
        n++;
      }
    } catch {
      // stats unavailable → those events stay un-scored for corners/cards (honest)
    }
  }
  return n;
}

// ---- settlement: real corner/card counts for a finished leg ----
// Returns { cH, cA, kH, kA } or null (not finished / outside coverage).
async function fixtureStats(leg) {
  if (!key()) return null;
  const L = leagueFor(leg.tournament, leg.category);
  if (!L) return null; // outside top-5 → stays pending forever (honest)
  const list = await cached(`fx|${L.id}`, async () => {
    const j = await getJSON(`/leagues/${L.id}/fixtures?status=finished&season=${seasonOf(leg.kickoff)}&per_page=200`);
    return (j.data || []);
  }, 30 * 60 * 1000); // finished list refreshes every30min so fresh results settle promptly
  const byTeams = (f) =>
    sameTeam(f.teams && f.teams.home && f.teams.home.name, leg.home) &&
    sameTeam(f.teams && f.teams.away && f.teams.away.name, leg.away);
  const kc = leg.kickoff ? new Date(leg.kickoff).getTime() : NaN;
  const hit =
    list.find((f) => byTeams(f) && Number.isFinite(kc) && Math.abs(new Date(f.kickoff_utc).getTime() - kc) < 36 * 3600 * 1000) ||
    list.find((f) => byTeams(f)); // fallback: name pair is unique enough within a season
  if (!hit || !hit.corners) return null;
  const cy = (c) => (c ? (c.yellow || 0) + (c.red || 0) : 0);
  return {
    cH: hit.corners.home || 0,
    cA: hit.corners.away || 0,
    kH: cy(hit.cards && hit.cards.home),
    kA: cy(hit.cards && hit.cards.away),
  };
}

module.exports = { attachStats, fixtureStats, leagueFor, sameTeam, seasonOf };

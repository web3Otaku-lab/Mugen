'use strict';
// ============================================================
//  track.js — M5 results feed.
//  Every code booked through MUGEN is tracked with the model's
//  numbers at book time. When matches finish, legs settle
//  against the real score → hit-rate, flat-stake P/L and
//  calibration — the honest answer to "is the model any good?".
//  Storage: data/tracks.json (best-effort on Render free tier:
//  survives spin-down, resets on redeploy — real persistence = M5b).
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { norm, nameScore } = require('./parser');

const FILE = path.join(__dirname, 'data', 'tracks.json');
let tracks = [];
const endedCache = new Map(); // eventId → brief (final scores never change)

try { tracks = JSON.parse(fs.readFileSync(FILE, 'utf8')) || []; } catch { tracks = []; }

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(tracks));
  } catch (e) {
    console.error('track save failed:', e.message);
  }
}

function add(entry) {
  const item = {
    id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    created: Date.now(),
    ...entry,
  };
  tracks.push(item);
  if (tracks.length > 400) tracks.shift(); // keep memory/disk bounded
  save();
  return item;
}

function forChat(chatId) {
  return tracks.filter((t) => t.chatId === chatId);
}

// ---- settlement rules (pure) ----
// pick: {type: WIN|DRAW|OU|DNB|DC, side, line, ouDir, dcCode}
function settleLeg(pick, h, a, home, away) {
  if (!pick) return null;
  const total = h + a;
  const homeWin = h > a;
  if (pick.type === 'WIN') {
    const side = pick.side || 'Home';
    return side === 'Home' ? (homeWin ? 'won' : 'lost') : (!homeWin && h !== a ? 'won' : 'lost');
  }
  if (pick.type === 'DRAW') return h === a ? 'won' : 'lost';
  if (pick.type === 'OU') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    if (total === line) return 'push'; // Asian integer line
    const over = total > line;
    return (pick.ouDir === 'Over') === over ? 'won' : 'lost';
  }
  if (pick.type === 'DNB') {
    if (h === a) return 'push';
    const side = pick.side || 'Home';
    return side === 'Home' ? (homeWin ? 'won' : 'lost') : (homeWin ? 'lost' : 'won');
  }
  if (pick.type === 'DC') {
    const c = pick.dcCode;
    if (typeof c === 'string') {
      const k = c.toLowerCase();
      if (k === '1x' || k === 'x1') return h >= a ? 'won' : 'lost';
      if (k === '2x' || k === 'x2') return a >= h ? 'won' : 'lost';
      if (k === '12') return h !== a ? 'won' : 'lost';
      return null;
    }
    if (c && c.team) {
      // relative "team or draw" — resolve side by name against the fixture
      const side =
        nameScore(norm(String(c.team)), norm(home)) >= nameScore(norm(String(c.team)), norm(away))
          ? 'Home'
          : 'Away';
      const doesntLose = side === 'Home' ? h >= a : a >= h;
      return doesntLose ? 'won' : 'lost';
    }
    return null;
  }
  if (pick.type === 'OE') {
    const isOdd = total % 2 === 1;
    return (pick.oddEven === 'Odd') === isOdd ? 'won' : 'lost';
  }
  if (pick.type === 'COMBO') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    if (total === line) return 'push'; // integer-line push on the O/U part
    const ouOk = (pick.ouDir === 'Over') === (total > line);
    const bothScore = h > 0 && a > 0;
    const ggOk = pick.gg === bothScore;
    return ouOk && ggOk ? 'won' : 'lost';
  }
  return null;
}

// Translate a model/booking pick descriptor into a structured pick for
// settlement. marketId:1=1X2,10=DC,11=DNB,18=O/U,26=Odd/Even,36=O/U+GG.
function pickFromModel(p) {
  if (!p) return null;
  const mid = String(p.marketId ?? '');
  const desc = String(p.outcomeDesc || '');
  const d = desc.toLowerCase();
  if (mid === '1') {
    if (d.includes('draw')) return { type: 'DRAW' };
    if (d.includes('home')) return { type: 'WIN', side: 'Home' };
    if (d.includes('away')) return { type: 'WIN', side: 'Away' };
    return null;
  }
  if (mid === '10') {
    if (/home or draw|draw or home/.test(d)) return { type: 'DC', dcCode: '1x' };
    if (/draw or away|away or draw/.test(d)) return { type: 'DC', dcCode: '2x' };
    if (/home or away|away or home/.test(d)) return { type: 'DC', dcCode: '12' };
    return null;
  }
  if (mid === '11') return { type: 'DNB', side: d.includes('away') ? 'Away' : 'Home' };
  if (mid === '18') {
    const m = desc.match(/(over|under)\s*([\d.]+)/i);
    if (m) return { type: 'OU', ouDir: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(), line: parseFloat(m[2]) };
    const line = parseFloat(String(p.specifier || '').replace(/[^0-9.]/g, ''));
    if (Number.isFinite(line)) return { type: 'OU', ouDir: d.includes('under') ? 'Under' : 'Over', line };
    return null;
  }
  if (mid === '26') return { type: 'OE', oddEven: d.includes('odd') ? 'Odd' : 'Even' };
  if (mid === '36') {
    const m = desc.match(/(over|under)\s*([\d.]+)\s*&\s*(yes|no)/i);
    if (m) {
      return {
        type: 'COMBO',
        ouDir: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(),
        line: parseFloat(m[2]),
        gg: m[3].toLowerCase() === 'yes',
      };
    }
    return null;
  }
  return null; // handicap / unknown → stays pending (honest, never guessed)
}

function applyResult(leg, brief) {
  const m = String(brief.setScore || '').match(/(\d+)\s*:\s*(\d+)/);
  if (!m) return false;
  const h = Number(m[1]);
  const a = Number(m[2]);
  const r = settleLeg(leg.pick, h, a, leg.home, leg.away);
  if (!r) return false;
  leg.score = `${h}:${a}`;
  leg.result = r;
  return true;
}

// settle every kicked-off, unsettled leg of this chat; fetchBrief(eventId)
async function settleChat(chatId, fetchBrief) {
  const now = Date.now();
  for (const t of forChat(chatId)) {
    for (const leg of t.legs || []) {
      if (leg.result) continue;
      if ((leg.kickoff || 0) > now) continue; // not kicked off yet
      let brief = endedCache.get(leg.eventId);
      if (!brief) {
        try {
          brief = await fetchBrief(leg.eventId);
        } catch {
          continue; // rate-limit / upstream blip → try again next /track
        }
        if (!brief || !/ended|finished/i.test(String(brief.matchStatus || ''))) continue; // still playing
        endedCache.set(leg.eventId, brief);
      }
      applyResult(leg, brief);
    }
  }
  save();
}

function avg(xs) {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

function summarize(list) {
  const legs = (list || []).flatMap((t) => t.legs || []);
  const decided = legs.filter((l) => l.result === 'won' || l.result === 'lost' || l.result === 'push');
  const won = decided.filter((l) => l.result === 'won').length;
  const lost = decided.filter((l) => l.result === 'lost').length;
  const push = decided.filter((l) => l.result === 'push').length;
  const pending = legs.length - decided.length;
  const pnl = decided.reduce(
    (s, l) => s + (l.result === 'won' ? (l.odds || 1) - 1 : l.result === 'lost' ? -1 : 0),
    0
  );
  const byFam = {};
  for (const l of decided) {
    const f = l.family || 'OTHER';
    byFam[f] = byFam[f] || { settled: 0, won: 0 };
    byFam[f].settled++;
    if (l.result === 'won') byFam[f].won++;
  }
  const wonP = decided.filter((l) => l.result === 'won' && l.modelP != null).map((l) => l.modelP);
  const lostP = decided.filter((l) => l.result === 'lost' && l.modelP != null).map((l) => l.modelP);
  const decidedOutcomes = won + lost;
  return {
    slips: list.length,
    total: legs.length,
    settled: decided.length,
    won,
    lost,
    push,
    pending,
    hitRate: decidedOutcomes ? won / decidedOutcomes : null,
    pnl: Math.round(pnl * 100) / 100,
    byFam,
    calWon: avg(wonP),
    calLost: avg(lostP),
  };
}

module.exports = { add, forChat, settleChat, summarize, settleLeg, applyResult, pickFromModel };

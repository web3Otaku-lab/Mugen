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
  if (pick.type === 'BTTS') {
    const side = String(pick.bttsSide || '').toLowerCase();
    if (side !== 'yes' && side !== 'no') return null;
    const both = h > 0 && a > 0;
    return (side === 'yes') === both ? 'won' : 'lost';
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
  // ---- mega-menu settlement (all from the final score) ----
  if (pick.type === 'AH') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    const mine = pick.side === 'Away' ? a + line : h + line;
    const other = pick.side === 'Away' ? h : a;
    if (mine === other) return 'push';
    return mine > other ? 'won' : 'lost';
  }
  if (pick.type === 'CS') return `${h}:${a}` === String(pick.score || '').replace(/\s/g, '') ? 'won' : 'lost';
  if (pick.type === 'WM') {
    const c = String(pick.call || '');
    const d = h - a;
    if (/^draw$/i.test(c)) return d === 0 ? 'won' : 'lost';
    const m = /^(home|away) by (\d)(\+)?$/i.exec(c);
    if (!m) return null;
    const sign = /^home$/i.test(m[1]) ? 1 : -1;
    const n = +m[2], plus = !!m[3];
    const md = d * sign;
    return plus ? (md >= n ? 'won' : 'lost') : (md === n ? 'won' : 'lost');
  }
  if (pick.type === 'SHEET') {
    const sheet = pick.home ? a === 0 : h === 0;
    return (!!pick.yes) === sheet ? 'won' : 'lost';
  }
  if (pick.type === 'TOTEAM') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    const g = pick.side === 'Away' ? a : h;
    if (Number.isInteger(line) && g === line) return 'push';
    return (pick.dir === 'Over') === (g > line) ? 'won' : 'lost';
  }
  if (pick.type === 'EXACT') {
    const c = String(pick.n || '');
    const tot = h + a;
    if (/\+$/.test(c)) return tot >= parseInt(c, 10) ? 'won' : 'lost';
    return tot === parseInt(c, 10) ? 'won' : 'lost';
  }
  if (pick.type === 'RANGE') {
    const c = String(pick.r || '');
    const tot = h + a;
    if (/^\d+\+$/.test(c)) return tot >= parseInt(c, 10) ? 'won' : 'lost';
    const rr = /^(\d+)-(\d+)$/.exec(c);
    if (!rr) return null;
    return (tot >= +rr[1] && tot <= +rr[2]) ? 'won' : 'lost';
  }
  if (pick.type === 'TTTS') {
    const hs = h > 0, as = a > 0;
    const c = String(pick.call || '').toLowerCase();
    if (c === 'none') return (!hs && !as) ? 'won' : 'lost';
    if (c === 'only home') return (hs && !as) ? 'won' : 'lost';
    if (c === 'only away') return (!hs && as) ? 'won' : 'lost';
    if (c.startsWith('both')) return (hs && as) ? 'won' : 'lost';
    return null;
  }
  if (pick.type === 'TEAME') {
    const g = pick.side === 'Away' ? a : h;
    return (pick.oddEven === 'Odd') === (g % 2 === 1) ? 'won' : 'lost';
  }
  if (pick.type === 'NIL') {
    const winNil = pick.home ? (h > a && a === 0) : (a > h && h === 0);
    return (!!pick.yes) === winNil ? 'won' : 'lost';
  }
  if (pick.type === 'RGC') {
    const res = pick.side === 'home' ? h > a : pick.side === 'draw' ? h === a : a > h;
    return (res && ((h > 0 && a > 0) === !!pick.gg)) ? 'won' : 'lost';
  }
  if (pick.type === 'ROC') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    if (h + a === line) return 'push';
    const res = pick.side === 'home' ? h > a : pick.side === 'draw' ? h === a : a > h;
    return (res && ((pick.dir === 'Over') === (h + a > line))) ? 'won' : 'lost';
  }
  if (pick.type === 'DGC') {
    const covers = pick.dc === 'home/draw' ? h >= a : pick.dc === 'home/away' ? h !== a : a >= h;
    return (covers && ((h > 0 && a > 0) === !!pick.gg)) ? 'won' : 'lost';
  }
  if (pick.type === 'DOC') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    if (h + a === line) return 'push';
    const covers = pick.dc === 'home/draw' ? h >= a : pick.dc === 'home/away' ? h !== a : a >= h;
    return (covers && ((pick.dir === 'Over') === (h + a > line))) ? 'won' : 'lost';
  }
  if (pick.type === 'UNI') {
    const t = pick.term === 'home' ? h > a : pick.term === 'draw' ? h === a : a > h;
    let cond = t;
    if (pick.gg) cond = cond || (h > 0 && a > 0);
    if (pick.line != null) {
      const line = parseFloat(pick.line);
      if (!Number.isFinite(line)) return null;
      cond = cond || (pick.dir === 'Over' ? h + a > line : h + a < line);
    }
    return (!!pick.yes) === cond ? 'won' : 'lost';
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
  if (mid === '29') {
    if (d.startsWith('yes')) return { type: 'BTTS', bttsSide: 'Yes' };
    if (d.startsWith('no')) return { type: 'BTTS', bttsSide: 'No' };
    return null;
  }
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
  const cap = (s) => String(s)[0].toUpperCase() + String(s).slice(1).toLowerCase();
  if (mid === '16') {
    const m = desc.match(/(home|away)\s*\(\s*([+-]?[\d.]+)\s*\)/i);
    if (m) return { type: 'AH', side: cap(m[1]), line: parseFloat(m[2]) };
    return null;
  }
  if (mid === '45') return /^\d{1,2}:\d{1,2}$/.test(desc) ? { type: 'CS', score: desc } : null;
  if (mid === '15') {
    if (/^(home|away) by \d+\+?$/i.test(desc) || /^draw$/i.test(desc)) return { type: 'WM', call: desc };
    return null;
  }
  if (mid === '31' || mid === '32') return { type: 'SHEET', home: mid === '31', yes: d.startsWith('yes') };
  if (mid === '19' || mid === '20') {
    const m = desc.match(/(over|under)\s*([\d.]+)/i);
    if (m) return { type: 'TOTEAM', side: mid === '19' ? 'Home' : 'Away', dir: cap(m[1]), line: parseFloat(m[2]) };
    return null;
  }
  if (mid === '21') return { type: 'EXACT', n: desc };
  if (mid === '25') return { type: 'RANGE', r: desc };
  if (mid === '30') return { type: 'TTTS', call: desc };
  if (mid === '27' || mid === '28') return { type: 'TEAME', side: mid === '27' ? 'Home' : 'Away', oddEven: d.startsWith('odd') ? 'Odd' : 'Even' };
  if (mid === '33' || mid === '34') return { type: 'NIL', home: mid === '33', yes: d.startsWith('yes') };
  if (mid === '35') {
    const m = desc.match(/^(home|draw|away)\s*&\s*(yes|no)$/i);
    if (m) return { type: 'RGC', side: m[1].toLowerCase(), gg: m[2].toLowerCase() === 'yes' };
    return null;
  }
  if (mid === '37') {
    const m = desc.match(/^(home|draw|away)\s*&\s*(over|under)\s*([\d.]+)/i);
    if (m) return { type: 'ROC', side: m[1].toLowerCase(), dir: cap(m[2]), line: parseFloat(m[3]) };
    return null;
  }
  if (mid === '546') {
    const m = desc.match(/^(home\/draw|home\/away|draw\/away)\s*&\s*(yes|no)$/i);
    if (m) return { type: 'DGC', dc: m[1].toLowerCase(), gg: m[2].toLowerCase() === 'yes' };
    return null;
  }
  if (mid === '547') {
    const m = desc.match(/^(home\/draw|home\/away|draw\/away)\s*&\s*(over|under)\s*([\d.]+)/i);
    if (m) return { type: 'DOC', dc: m[1].toLowerCase(), dir: cap(m[2]), line: parseFloat(m[3]) };
    return null;
  }
  if (['854', '855', '856', '857', '858', '859'].includes(mid)) {
    const md = String(p.marketDesc || '');
    const tm = /^(home team|draw|away)\s+or\s+(over|under)/i.exec(md);
    if (tm) {
      const lm = md.match(/(over|under)\s*([\d.]+)/i);
      return {
        type: 'UNI',
        term: tm[1].toLowerCase() === 'home team' ? 'home' : tm[1].toLowerCase(),
        dir: cap(tm[2]),
        line: lm ? parseFloat(lm[2]) : null,
        yes: d.startsWith('yes'),
      };
    }
    return null;
  }
  if (['860', '861', '862'].includes(mid)) {
    const md = String(p.marketDesc || '');
    const tm = /^(home team|draw|away)\s+or\s*gg$/i.exec(md);
    if (tm) {
      return {
        type: 'UNI',
        term: tm[1].toLowerCase() === 'home team' ? 'home' : tm[1].toLowerCase(),
        gg: true,
        yes: d.startsWith('yes'),
      };
    }
    return null;
  }
  if (mid === '166') {
    const m = desc.match(/(over|under)\s*([\d.]+)/i);
    if (m) return { type: 'CORNU', dir: cap(m[1]), line: parseFloat(m[2]) };
    return null;
  }
  if (mid === '162') return { type: 'CORN1X2', side: d.startsWith('home') ? 'Home' : d.startsWith('draw') ? 'Draw' : 'Away' };
  if (mid === '800063') {
    const m = desc.match(/(\d+)\+/);
    if (m) return { type: 'CARDS', min: parseInt(m[1], 10) };
    return null;
  }
  return null; // unknown → stays pending (honest, never guessed)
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
// Corners/cards settle from the stats feed (counts), not the score feed.
function isStatsPick(pick) {
  const t = pick && pick.type;
  return t === 'CORNU' || t === 'CORN1X2' || t === 'CARDS';
}
function settleStatsLeg(pick, st) {
  if (!pick || !st) return null;
  if (pick.type === 'CORNU') {
    const line = parseFloat(pick.line);
    if (!Number.isFinite(line)) return null;
    const tot = st.cH + st.cA;
    if (tot === line) return 'push';
    return (pick.dir === 'Over') === (tot > line) ? 'won' : 'lost';
  }
  if (pick.type === 'CORN1X2') {
    if (st.cH === st.cA) return pick.side === 'Draw' ? 'won' : 'lost';
    return (pick.side === 'Home') === (st.cH > st.cA) ? 'won' : 'lost';
  }
  if (pick.type === 'CARDS') {
    const min = parseInt(pick.min, 10);
    if (!Number.isFinite(min)) return null;
    return st.kH + st.kA >= min ? 'won' : 'lost';
  }
  return null;
}

async function settleChat(chatId, fetchBrief, fetchStats) {
  const now = Date.now();
  for (const t of forChat(chatId)) {
    for (const leg of t.legs || []) {
      if (leg.result) continue;
      if ((leg.kickoff || 0) > now) continue; // not kicked off yet
      if (isStatsPick(leg.pick)) {
        if (!fetchStats) continue;
        let counts = null;
        try {
          counts = await fetchStats(leg);
        } catch {
          continue; // rate-limit / upstream blip → try again next /track
        }
        if (!counts) continue; // not finished / outside stats coverage → honest pending
        const r = settleStatsLeg(leg.pick, counts);
        if (!r) continue;
        leg.score = leg.pick.type === 'CARDS'
          ? `cards ${counts.kH + counts.kA}`
          : `corners ${counts.cH}:${counts.cA}`;
        leg.result = r;
        continue;
      }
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

// ============================================================
//  parser.js — turns messy text into a structured bet slip.
//
//  Input : "Aston Villa win / Aston Villa vs Leeds over 2.5"
//  Output: resolved legs with real event/market/outcome ids
//          (ready for the booking endpoint) + friendly reasons
//          for anything we couldn't match.
//
//  Works with events=null too ("manual mode"): still trims and
//  structures the text, just without live odds/ids.
// ============================================================
'use strict';

const WORD_ALIAS = { utd: 'united', man: 'manchester', spurs: 'tottenham' };

// ---------- helpers ----------
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[.'’`-]/g, ' ')
    .replace(/\b(fc|sc|afc|cf|ca|ac|club)\b/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => WORD_ALIAS[w] || w)
    .join(' ')
    .trim();
}

function nameScore(hint, team) {
  if (!hint || !team) return 0;
  if (hint === team) return 100;
  if (hint.length >= 3 && team.includes(hint)) return 75;
  if (team.length >= 3 && hint.includes(team)) return 70;
  const th = hint.split(' ');
  const tt = new Set(team.split(' '));
  const hit = th.filter((w) => tt.has(w)).length;
  if (hit && hit === th.length) return 65;
  if (hit) return Math.round((40 * hit) / th.length);
  return 0;
}

function lastOccurrenceEnd(str, needle) {
  if (!needle) return -1;
  const i = str.toLowerCase().lastIndexOf(needle.toLowerCase());
  return i < 0 ? -1 : i + needle.length;
}

// ---------- 1) text -> raw picks ----------
function splitSegments(text) {
  const rough = String(text || '')
    .split(/\r?\n|[;•·]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const s of rough) {
    // Split on commas only when there's no "vs" on the line
    if (s.includes(',') && !/\bvs\b|\bv\s/i.test(s)) {
      out.push(...s.split(',').map((x) => x.trim()).filter(Boolean));
    } else {
      out.push(s);
    }
  }
  return out;
}

function parseSegment(seg) {
  const p = {
    raw: seg,
    type: null, // WIN | DRAW | OU | DC | DNB | null
    displayOdds: null,
    teamHome: null,
    teamAway: null,
    side: null, // for WIN/DNB: 'Home' | 'Away'
    dcCode: null, // '1x' | 'x2' | '12' | relative {team, mode}
    line: null, // for OU: 2.5
    ouDir: null, // 'Over' | 'Under'
    unsupported: null,
    junk: null,
  };
  let s = ` ${seg} `;

  // odds display only: "@1.50" / "odds 1.50"
  const oddsM = s.match(/(?:@|odds?[:\s*]+)\s*(\d{1,2}\.\d{1,2})\b/i);
  if (oddsM) {
    p.displayOdds = parseFloat(oddsM[1]);
    s = s.replace(oddsM[0], ' ');
  }

  // ---- mega-menu text syntaxes (keyword-guarded, consume their full match) ----

  // Corners O/U — "corners over 9.5" (must precede generic O/U)
  const cornM = s.match(/\bcorners?\s+(over|under)\s+(\d{1,2}(?:\.\d+)?)\b/i);
  if (cornM && !p.type) {
    p.type = 'CORNU';
    p.cDir = cornM[1][0].toUpperCase() + cornM[1].slice(1).toLowerCase();
    p.cLine = parseFloat(cornM[2]);
    s = s.replace(cornM[0], ' ');
  }

  // Team total — "total over 1.5" (team comes from the team hint; must precede O/U)
  const ttM = !p.type && s.match(/\btotal\s+(over|under)\s+(\d{1,2}(?:\.\d+)?)\b/i);
  if (ttM) {
    p.type = 'TOTEAM';
    p.tDir = ttM[1][0].toUpperCase() + ttM[1].slice(1).toLowerCase();
    p.tLine = parseFloat(ttM[2]);
    s = s.replace(ttM[0], ' ');
  }

  // Cards — "cards 4+"
  const cardsM = !p.type && s.match(/\bcards?\s+(\d{1,2})\s*\+/i);
  if (cardsM) {
    p.type = 'CARDS';
    p.cardsMin = parseInt(cardsM[1], 10);
    s = s.replace(cardsM[0], ' ');
  }

  // Asian Handicap — "handicap -1.5" / "ah +1" (side = team hint)
  const ahM = !p.type && s.match(/\b(?:handicap|ah)\s*([+-]?\d{1,2}(?:\.\d+)?)\b/i);
  if (ahM) {
    p.type = 'AH';
    p.ahLine = parseFloat(ahM[1]);
    s = s.replace(ahM[0], ' ');
  }

  // Correct score — "correct score 2:1" / "score 2:1"
  const csM = !p.type && s.match(/\b(?:correct\s+)?score\s+(\d{1,2}\s*:\s*\d{1,2})\b/i);
  if (csM) {
    p.type = 'CS';
    p.csScore = csM[1].replace(/\s/g, '');
    s = s.replace(csM[0], ' ');
  }

  // Winning margin — "winning margin home by 2" / "wm draw"
  const wmM = !p.type && s.match(/\b(?:winning\s+margin|wm)\s+(home\s+by\s+\d+\+?|away\s+by\s+\d+\+?|draw)\b/i);
  if (wmM) {
    p.type = 'WM';
    p.wmCall = wmM[1].replace(/\s+/g, ' ').toLowerCase();
    s = s.replace(wmM[0], ' ');
  }

  // Clean sheet — "clean sheet yes/no" with optional home/away word (side falls back to team hint)
  const shM = !p.type && s.match(/\b(home|away)?\s*clean\s+sheet(?:\s+(yes|no))?\b/i);
  if (shM && (shM[1] || shM[2] || /clean/i.test(s))) {
    p.type = 'SHEET';
    p.sheetHome = shM[1] ? /^home$/i.test(shM[1]) : null; // null → resolved from team hint
    p.sheetYes = shM[2] ? /^yes$/i.test(shM[2]) : true;
    s = s.replace(shM[0], ' ');
  }

  // Exact goals — "exactly 3 goals" / "exact goals 6+"
  const exM = !p.type && s.match(/\bexactly\s+(\d{1,2})\s+goals?\b|\bexact\s+goals?\s+(\d{1,2}\+?)(?=\s|$)/i);
  if (exM) {
    p.type = 'EXACT';
    p.exN = exM[1] ? exM[1] : exM[2];
    s = s.replace(exM[0], ' ');
  }

  // Goal range — "goal range 2-3" / "goal range 7+"
  const rgM = !p.type && s.match(/\bgoal\s+range\s+(\d{1,2}\s*-\s*\d{1,2}|\d{1,2}\+)(?=\s|$)/i);
  if (rgM) {
    p.type = 'RANGE';
    p.rgR = rgM[1].replace(/\s/g, '');
    s = s.replace(rgM[0], ' ');
  }

  // Over / Under
  const ouM = s.match(/\b(over|under)\b\s*[-:]?\s*(\d{1,2}(?:\.\d+)?)\b/i);
  if (ouM) {
    p.type = 'OU';
    p.ouDir = ouM[1][0].toUpperCase() + ouM[1].slice(1).toLowerCase();
    p.line = parseFloat(ouM[2]);
    s = s.replace(ouM[0], ' ');
  }

  // BTTS (market 29): "btts yes" / "both teams to score no" / "gg" / "ng"
  if (!p.type) {
    const bttsM = s.match(/\b(btts|both\s+teams\s+to\s+score|gg\/ng)\b/i);
    const ggM = bttsM ? null : s.match(/\b(gg|ng)\b/i);
    const mM = bttsM || ggM;
    if (mM) {
      const token = mM[1].toLowerCase();
      const ynM = s.match(/\b(yes|no)\b/i);
      const side = ynM
        ? (ynM[1].toLowerCase() === 'yes' ? 'Yes' : 'No')
        : token === 'gg' ? 'Yes'
        : token === 'ng' ? 'No'
        : null;
      if (side) {
        p.type = 'BTTS';
        p.bttsSide = side;
        s = s.replace(mM[0], ' ').replace(/\b(yes|no)\b/i, ' ');
      } else {
        p.unsupported = 'BTTS needs a side: write "btts yes" or "btts no".';
        s = s.replace(mM[0], ' ');
      }
    }
  }

  // Double chance codes: 1x / x1 / 12 / 2x / x2
  if (!p.type) {
    const dcM = s.match(/\b(1x|x1|12|2x|x2)\b/i);
    if (dcM) {
      p.type = 'DC';
      p.dcCode = dcM[1].toLowerCase();
      s = s.replace(dcM[0], ' ');
    }
  }

  // Double chance phrases: "Leeds win or draw" / "draw or Leeds"
  if (!p.type) {
    const rel1 = s.match(/\b([\w'][\w']*(?:\s+[\w'][\w']*){0,2}?)\s+(?:win\s+)?or\s+draw\b/i);
    const rel2 = s.match(/\bdraw\s+or\s+([\w'][\w']*(?:\s+[\w'][\w']*){0,2}?)\b/i);
    if (rel1 || rel2) {
      p.type = 'DC';
      const m = rel1 || rel2;
      const team = (rel1 ? m[1] : m[1]).trim();
      p.dcCode = { team, mode: rel1 ? 'team-or-draw' : 'draw-or-team' };
      s = s.replace(m[0], ' ');
    }
  }

  // Draw no bet
  if (!p.type && /\b(?:dnb|draw\s+no\s+bet)\b/i.test(s)) {
    p.type = 'DNB';
    s = s.replace(/\b(?:dnb|draw\s+no\s+bet)\b/i, ' ');
  }

  // Plain draw
  if (!p.type && /\bdraw\b/i.test(s)) {
    p.type = 'DRAW';
    s = s.replace(/\bdraw\b/i, ' ');
  }

  // "win" flag
  let winFlag = false;
  if (/\b(?:straight\s+)?wins?\b/i.test(s)) {
    winFlag = true;
    s = s.replace(/\b(?:straight\s+)?wins?\b/i, ' ');
  }

  // strip common junk words
  s = s.replace(/\b(?:ml|moneyline|fav(?:orites?)?|w|to|pick|bet)\b/gi, ' ');

  // "A vs B" pair (after pick-words removed so away side stays clean)
  const vsM = s.match(/(.+?)\s+(?:vs?\.?|versus)\s+(.+?)(?:\s+[-–—]\s+|$)/i);
  if (vsM) {
    p.teamHome = vsM[1].trim();
    p.teamAway = (vsM[2] || '').trim();
    s = s.slice(0, vsM.index || 0) + ' ' + s.slice((vsM.index || 0) + vsM[0].length);
  }

  // leftover text = single team hint
  const leftover = s.replace(/\s+/g, ' ').trim().replace(/^[-–—:]+|[-–—:]+$/g, '').trim();
  if (!p.teamHome && leftover) p.teamHome = leftover;

  // default type: a lone team name means "that team wins", but a bare
  // "A vs B" with no keyword is just context for the next line — never
  // guess a bet from it.
  if (!p.type && !p.unsupported) {
    if (p.teamHome && p.teamAway && !winFlag) p.defaultedPair = true;
    else if (p.teamHome || p.teamAway) p.type = 'WIN';
    else p.junk = "Couldn't understand this line";
  }

  // pair + WIN/DNB: the team named LAST in the line is the pick
  if (p.teamAway && (p.type === 'WIN' || p.type === 'DNB')) {
    const endH = lastOccurrenceEnd(seg, p.teamHome);
    const endA = lastOccurrenceEnd(seg, p.teamAway);
    if (endA >= endH) p.side = 'Away';
    else p.side = 'Home';
  }

  // DC relative phrase with a team name -> single-team hint
  if (p.type === 'DC' && p.dcCode && typeof p.dcCode === 'object') {
    if (!p.teamHome) p.teamHome = p.dcCode.team;
  }

  return p;
}

function parseText(text) {
  return splitSegments(text).map(parseSegment).filter(Boolean);
}

// ---------- 2) picks + events -> slip ----------
function findEvent(pick, events) {
  const h = pick.teamHome ? norm(pick.teamHome) : null;
  const a = pick.teamAway ? norm(pick.teamAway) : null;
  if (!h && !a) return null;

  const scored = [];
  for (const ev of events) {
    const eh = norm(ev.homeTeamName);
    const ea = norm(ev.awayTeamName);
    if (h && a) {
      const s1 = Math.min(nameScore(h, eh), nameScore(a, ea));
      if (s1 >= 60) scored.push({ ev, score: nameScore(h, eh) + nameScore(a, ea), swapped: false });
      const s2 = Math.min(nameScore(h, ea), nameScore(a, eh));
      if (s2 >= 60) scored.push({ ev, score: nameScore(h, ea) + nameScore(a, eh), swapped: true });
    } else {
      const sh = nameScore(h || a, eh);
      const sa = nameScore(h || a, ea);
      const best = Math.max(sh, sa);
      if (best >= 60) scored.push({ ev, score: best, swapped: false });
    }
  }
  if (!scored.length) return null;
  scored.sort((x, y) => y.score - x.score || x.ev.estimateStartTime - y.ev.estimateStartTime);
  return scored[0];
}

function findOutcome(ev, pick, swapped) {
  const markets = ev.markets || [];
  const num = (v) => parseFloat(v);

  if (pick.type === 'WIN' || pick.type === 'DRAW' || pick.type === 'DNB') {
    const want = pick.type === 'DRAW' ? 'Draw' : pick.side || 'Home';
    const m = markets.find((m) => /^1x2$/i.test(m.desc) && !/2up/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc.toLowerCase() === want.toLowerCase());
    return o ? { market: m, outcome: o } : null;
  }

  if (pick.type === 'DC') {
    const m = markets.find((m) => m.desc === 'Double Chance');
    if (!m) return null;
    let label;
    if (typeof pick.dcCode === 'string') {
      const map = { '1x': 'Home or Draw', x1: 'Home or Draw', '12': 'Home or Away', '2x': 'Draw or Away', x2: 'Draw or Away' };
      label = map[pick.dcCode];
      if (swapped && (pick.dcCode === '1x' || pick.dcCode === 'x1')) label = 'Draw or Away';
      else if (swapped && (pick.dcCode === '2x' || pick.dcCode === 'x2')) label = 'Home or Draw';
    } else {
      // relative: team-or-draw / draw-or-team on the hinted team's side
      const side = pick.side || (nameScore(norm(pick.dcCode.team), norm(ev.homeTeamName)) >= nameScore(norm(pick.dcCode.team), norm(ev.awayTeamName)) ? 'Home' : 'Away');
      label = pick.dcCode.mode === 'team-or-draw'
        ? side === 'Home' ? 'Home or Draw' : 'Draw or Away'
        : side === 'Home' ? 'Home or Draw' : 'Draw or Away';
    }
    const o = m && (m.outcomes || []).find((o) => o.desc === label);
    return o ? { market: m, outcome: o } : null;
  }

  if (pick.type === 'OU') {
    // There is ONE market object per line ("Over 1", "Over 1.5", ...) —
    // search every Over/Under market for the exact line requested.
    const want = `${pick.ouDir} ${pick.line}`;
    for (const m of markets) {
      if (m.desc !== 'Over/Under') continue;
      const o = (m.outcomes || []).find(
        (o) => o.desc.toLowerCase() === want.toLowerCase()
      );
      if (o) {
        const spec =
          m.specifier != null && String(m.specifier).length
            ? String(m.specifier)
            : String(pick.line);
        return { market: m, outcome: o, specifier: spec };
      }
    }
    return null;
  }
  if (pick.type === 'BTTS') {
    const m = markets.find((m) => /^gg\/ng$/i.test(m.desc) || /both teams to score/i.test(m.desc));
    const want = String(pick.bttsSide || '').toLowerCase();
    const o = m && (m.outcomes || []).find((o) => o.desc.toLowerCase() === want);
    return o ? { market: m, outcome: o } : null;
  }
  if (pick.type === 'AH') {
    const L = parseFloat(pick.ahLine);
    if (!Number.isFinite(L)) return null;
    const side = pick.side === 'Away' ? 'Away' : 'Home';
    const mktLine = side === 'Home' ? L : -L; // market desc carries the HOME line
    for (const m of markets) {
      if (!/^asian handicap/i.test(m.desc)) continue;
      const ml = (m.desc.match(/(-?\d+(?:\.\d+)?)\s*$/) || [])[1];
      if (ml == null || Math.abs(parseFloat(ml) - mktLine) > 1e-9) continue;
      const o = (m.outcomes || []).find((o) => {
        const mm = /^(home|away)\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*\)$/i.exec(o.desc);
        return mm && mm[1].toLowerCase() === side.toLowerCase() && Math.abs(parseFloat(mm[2]) - L) < 1e-9;
      });
      if (o) return { market: m, outcome: o, specifier: m.specifier || null };
    }
    return null;
  }
  if (pick.type === 'CS') {
    const m = markets.find((m) => /^correct score$/i.test(m.desc));
    const want = String(pick.csScore || '').replace(/\s/g, '');
    const o = m && (m.outcomes || []).find((o) => o.desc.replace(/\s/g, '') === want);
    return o ? { market: m, outcome: o } : null;
  }
  if (pick.type === 'WM') {
    const m = markets.find((m) => /^winning margin/i.test(m.desc));
    const want = String(pick.wmCall || '').toLowerCase();
    const o = m && (m.outcomes || []).find((o) => o.desc.toLowerCase() === want);
    return o ? { market: m, outcome: o, specifier: m.specifier || null } : null;
  }
  if (pick.type === 'SHEET') {
    const home = pick.sheetHome == null ? (pick.side !== 'Away') : !!pick.sheetHome;
    const want = pick.sheetYes === false ? 'no' : 'yes';
    const m = markets.find((m) => home ? /^home team clean sheet$/i.test(m.desc) : /^away team clean sheet$/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc.toLowerCase() === want);
    return o ? { market: m, outcome: o } : null;
  }
  if (pick.type === 'TOTEAM') {
    const team = pick.side === 'Away' ? ev.awayTeamName : ev.homeTeamName;
    const want = `${pick.tDir} ${pick.tLine}`;
    for (const m of markets) {
      if (!/over\/under$/i.test(m.desc) || /^over\/under$/i.test(m.desc)) continue;
      if (!norm(m.desc).startsWith(norm(team))) continue;
      const o = (m.outcomes || []).find((o) => o.desc.toLowerCase() === want.toLowerCase());
      if (o) return { market: m, outcome: o, specifier: m.specifier || null };
    }
    return null;
  }
  if (pick.type === 'EXACT') {
    const m = markets.find((m) => /^exact goals$/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc === String(pick.exN));
    return o ? { market: m, outcome: o, specifier: m.specifier || null } : null;
  }
  if (pick.type === 'RANGE') {
    const m = markets.find((m) => /^goal range$/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc === String(pick.rgR));
    return o ? { market: m, outcome: o, specifier: m.specifier || null } : null;
  }
  if (pick.type === 'CORNU') {
    const want = `${pick.cDir} ${pick.cLine}`;
    const m = markets.find((m) => /^corners\s*-\s*over\/under$/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc.toLowerCase() === want.toLowerCase());
    return o ? { market: m, outcome: o, specifier: m.specifier || null } : null;
  }
  if (pick.type === 'CARDS') {
    const m = markets.find((m) => /^match cards$/i.test(m.desc));
    const o = m && (m.outcomes || []).find((o) => o.desc === `${pick.cardsMin}+`);
    return o ? { market: m, outcome: o } : null;
  }
  return null;
}

function labelFor(pick, ev) {
  const teams = ev ? `${ev.homeTeamName} vs ${ev.awayTeamName}` : pick.raw;
  if (pick.type === 'OU') return `${pick.ouDir} ${pick.line}`;
  if (pick.type === 'BTTS') return `BTTS ${pick.bttsSide}`;
  if (pick.type === 'AH') return `Handicap ${pick.side === 'Away' ? 'Away' : 'Home'} ${pick.ahLine}`;
  if (pick.type === 'CS') return `Score ${pick.csScore}`;
  if (pick.type === 'WM') return `Winning margin ${pick.wmCall}`;
  if (pick.type === 'SHEET') return `${pick.sheetHome == null && pick.side === 'Away' || pick.sheetHome ? 'Home' : 'Away'} clean sheet ${pick.sheetYes === false ? 'No' : 'Yes'}`;
  if (pick.type === 'TOTEAM') return `${pick.side === 'Away' ? 'Away' : 'Home'} total ${pick.tDir} ${pick.tLine}`;
  if (pick.type === 'EXACT') return `Exactly ${pick.exN} goals`;
  if (pick.type === 'RANGE') return `Goals ${pick.rgR}`;
  if (pick.type === 'CORNU') return `Corners ${pick.cDir} ${pick.cLine}`;
  if (pick.type === 'CARDS') return `Cards ${pick.cardsMin}+`;
  if (pick.type === 'DRAW') return 'Draw';
  if (pick.type === 'DNB') return `Draw no bet (${pick.side || 'Home'})`;
  if (pick.type === 'DC') {
    if (typeof pick.dcCode === 'string') {
      const map = { '1x': '1X', x1: '1X', '12': '12', '2x': 'X2', x2: 'X2' };
      return `Double chance ${map[pick.dcCode]}`;
    }
    return `${pick.dcCode.team} or draw`;
  }
  // WIN
  const side = pick.side || 'Home';
  const team = ev
    ? side === 'Home' ? ev.homeTeamName : ev.awayTeamName
    : pick.teamAway && !pick.teamHome ? pick.teamAway : pick.teamHome;
  return `${team} to win`;
}

/**
 * Build the slip.
 * @param {string} text  user's pasted text
 * @param {Array|null} events  fixture list; null => manual mode
 */
function resolveSlip(text, events) {
  const picks = parseText(text);
  const legs = [];
  const seen = new Set();
  let ctx = null; // inherited team context across lines

  for (const pick of picks) {
    // remember team context ("A vs B" then "over 2.5" on the next line).
    // A pick that names its own team NEVER inherits from context —
    // otherwise "Leeds win or draw" after "A vs Leeds" becomes "Leeds vs Leeds".
    if (pick.teamHome && pick.teamAway) ctx = { home: pick.teamHome, away: pick.teamAway };
    else if (pick.teamHome) ctx = { home: pick.teamHome, away: null };
    const usePair =
      pick.teamHome || pick.teamAway
        ? pick
        : ctx
          ? { ...pick, teamHome: ctx.home, teamAway: ctx.away }
          : pick;

    // bare "A vs B" line: context only, ask for a pick
    if (pick.defaultedPair) {
      legs.push({
        status: 'unresolved',
        raw: pick.raw,
        reason: 'Match noted — add a pick for it: win, over 2.5, 1x, draw, dnb…',
      });
      continue;
    }

    if (pick.unsupported || pick.junk) {
      legs.push({ status: 'unresolved', raw: pick.raw, reason: pick.unsupported || pick.junk });
      continue;
    }

    if (!events) {
      // manual mode: structure only, no ids/odds
      legs.push({ status: 'manual', raw: pick.raw, pickLabel: labelFor(pick, null) });
      continue;
    }

    const match = findEvent(usePair, events);
    if (!match) {
      legs.push({
        status: 'unresolved',
        raw: pick.raw,
        reason: usePair.teamAway || usePair.teamHome
          ? `No upcoming match found for "${usePair.teamAway ? `${usePair.teamHome} vs ${usePair.teamAway}` : usePair.teamHome}" in the next 7 days — check the spelling or add the opponent.`
          : 'Could not find a team for this line.',
      });
      continue;
    }
    const ev = match.ev;
    const side = pick.side || (usePair.teamHome
      ? nameScore(norm(usePair.teamHome), norm(ev.homeTeamName)) >= nameScore(norm(usePair.teamHome), norm(ev.awayTeamName)) ? 'Home' : 'Away'
      : 'Home');
    const pickWithSide = { ...pick, side };

    const found = findOutcome(ev, pickWithSide, match.swapped);
    if (!found) {
      legs.push({ status: 'unresolved', raw: pick.raw, reason: `Matched ${ev.homeTeamName} vs ${ev.awayTeamName}, but that market isn't available for this game.` });
      continue;
    }

    const key = `${ev.eventId}|${found.market.id}|${found.outcome.id}|${found.specifier || ''}`;
    if (seen.has(key)) {
      legs.push({ status: 'unresolved', raw: pick.raw, reason: 'Duplicate of an earlier pick — removed.' });
      continue;
    }
    seen.add(key);

    legs.push({
      status: 'resolved',
      raw: pick.raw,
      // structured pick — M5 results feed settles against this
      // structured pick — normalized to the names settleLeg reads
      // (pickFromModel emits the same names for build/swap legs)
      pick: (() => {
        const pw = pickWithSide;
        return {
          type: pw.type,
          side: pw.side || null,
          line: pw.type === 'AH' ? pw.ahLine : pw.type === 'TOTEAM' ? pw.tLine : pw.type === 'CORNU' ? pw.cLine : pw.line ?? null,
          ouDir: pw.ouDir || null,
          dcCode: pw.dcCode ?? null,
          bttsSide: pw.bttsSide ?? null,
          score: pw.csScore ?? null,
          call: pw.wmCall ?? null,
          home: pw.type === 'SHEET' ? (pw.sheetHome != null ? pw.sheetHome : pw.side !== 'Away') : null,
          yes: pw.type === 'SHEET' ? pw.sheetYes !== false : null,
          dir: pw.tDir || pw.cDir || null,
          n: pw.exN ?? null,
          r: pw.rgR ?? null,
          min: pw.cardsMin ?? null,
        };
      })(),
      eventId: ev.eventId,
      home: ev.homeTeamName,
      away: ev.awayTeamName,
      kickoff: ev.estimateStartTime,
      tournament: ev.tournament,
      marketId: found.market.id,
      outcomeId: found.outcome.id,
      specifier: found.specifier || null,
      pickLabel: labelFor(pickWithSide, ev),
      odds: parseFloat(found.outcome.odds) || null,
      displayOdds: pick.displayOdds,
    });
  }

  const resolved = legs.filter((l) => l.status === 'resolved');
  const combined =
    resolved.length && resolved.every((l) => l.odds > 0)
      ? Math.round(resolved.reduce((acc, l) => acc * l.odds, 1) * 100) / 100
      : null;

  return {
    legs,
    combinedOdds: combined,
    resolvedCount: resolved.length,
    totalCount: legs.length,
    manual: !events,
  };
}

module.exports = { parseText, resolveSlip, norm, nameScore };

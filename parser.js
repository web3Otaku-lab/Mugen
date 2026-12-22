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

  // Over / Under
  const ouM = s.match(/\b(over|under)\b\s*[-:]?\s*(\d{1,2}(?:\.\d+)?)\b/i);
  if (ouM) {
    p.type = 'OU';
    p.ouDir = ouM[1][0].toUpperCase() + ouM[1].slice(1).toLowerCase();
    p.line = parseFloat(ouM[2]);
    s = s.replace(ouM[0], ' ');
  }

  // BTTS — recognized but unsupported for now
  const bttsM = s.match(/\b(btts|both\s+teams\s+to\s+score|gg\/ng)\b/i);
  if (bttsM && !p.type) {
    p.unsupported = 'Both-teams-to-score picks aren\'t supported yet — try 1X2, over/under, double chance or draw-no-bet.';
    s = s.replace(bttsM[0], ' ');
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
  return null;
}

function labelFor(pick, ev) {
  const teams = ev ? `${ev.homeTeamName} vs ${ev.awayTeamName}` : pick.raw;
  if (pick.type === 'OU') return `${pick.ouDir} ${pick.line}`;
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
      pick: {
        type: pickWithSide.type,
        side: pickWithSide.side || null,
        line: pickWithSide.line ?? null,
        ouDir: pickWithSide.ouDir || null,
        dcCode: pickWithSide.dcCode ?? null,
      },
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

// ============================================================
//  model.js — the math brain (pure functions, no I/O).
//
//  Anchors on the 1X2 market (sharpest, most liquid), fits a
//  goals model (lambda home / lambda away), then derives fair
//  probabilities for every OTHER market (O/U, Odd/Even, GG combos).
//  When a market disagrees with the anchor — that's an edge
//  (mispricing vs the model's consensus).
//
//  Model choices (and why):
//  - Team goals ~ Negative Binomial (variance ≈1.4× mean): plain
//    Poisson underestimates blowouts and fakes "Under" edges in
//    mismatch games. M5 calibrates this against real results.
//  - Integer O/U lines are Asian-style: Under2 wins on0-1, PUSHES
//    on exactly2 — win probs use strict bounds.
//  - Double Chance outcomes overlap (each result counted twice) —
//    de-vig needs a cover factor of2, not1.
//
//  Honesty note: this is a market-consistency model, not a
//  crystal ball. Edges = model-vs-market disagreements.
// ============================================================
'use strict';

const MAX_G = 25; // goal cap for pmf sums (NB tails are fatter)
const LAMBDA_MIN = 0.05;
const LAMBDA_MAX = 6.0;
const NB_VAR_MULT = 1.4; // goal variance ≈1.4 × mean (over-dispersion)

// ---------- goal distributions ----------
function poissonPmf(lambda) {
  const p = new Float64Array(MAX_G + 1);
  let term = Math.exp(-lambda);
  p[0] = term;
  for (let k = 1; k <= MAX_G; k++) {
    term *= lambda / k;
    p[k] = term;
  }
  return p;
}

// Negative Binomial: mean λ, var = λ + λ²/size, sized so var ≈1.4λ
function nbinomPmf(lambda) {
  const size = Math.max(0.2, lambda / (NB_VAR_MULT - 1)); // var =1.4λ → size = λ/0.4
  const p = size / (size + lambda);
  const out = new Float64Array(MAX_G + 1);
  out[0] = Math.pow(p, size);
  for (let n = 1; n <= MAX_G; n++) {
    out[n] = out[n - 1] * ((n - 1 + size) / n) * (1 - p);
  }
  return out;
}

const nbCache = new Map();
function nbinomCached(lambda) {
  const key = Math.round(lambda * 1000);
  let p = nbCache.get(key);
  if (!p) {
    p = normPmf(nbinomPmf(key / 1000));
    if (nbCache.size > 40000) nbCache.clear();
    nbCache.set(key, p);
  }
  return p;
}

function normPmf(p) {
  let s = 0;
  for (let k = 0; k < p.length; k++) s += p[k];
  if (s > 0) for (let k = 0; k < p.length; k++) p[k] /= s;
  return p;
}

// P(home win / draw / away win) from independent goal diffs
function matchProbs(pH, pA) {
  let h = 0, d = 0, a = 0;
  for (let i = 0; i <= MAX_G; i++) {
    const ph = pH[i];
    if (ph < 1e-12) continue;
    for (let j = 0; j <= MAX_G; j++) {
      const pr = ph * pA[j];
      if (pr < 1e-12) continue;
      if (i > j) h += pr;
      else if (i === j) d += pr;
      else a += pr;
    }
  }
  const s = h + d + a || 1;
  return { pH: h / s, pD: d / s, pA: a / s };
}

// Fit lambdas so model 1X2 probs match the market's fair 1X2 probs.
// Two-stage grid search — coarse results memoized across events
// (every event shares the same grid), refine is per-event.
const fitEvalCache = new Map();

function fitLambdas(pH, pD, pA) {
  let bestH = 1.0, bestA = 1.0, bestErr = Infinity;

  const evalPair = (lh, la) => {
    const key = (Math.round(lh * 1000) << 20) | Math.round(la * 1000);
    let m = fitEvalCache.get(key);
    if (!m) {
      m = matchProbs(nbinomCached(lh), nbinomCached(la));
      if (fitEvalCache.size > 60000) fitEvalCache.clear();
      fitEvalCache.set(key, m);
    }
    const err = (m.pH - pH) ** 2 + (m.pD - pD) ** 2 + (m.pA - pA) ** 2;
    if (err < bestErr) { bestErr = err; bestH = lh; bestA = la; }
  };

  // coarse
  for (let lh = LAMBDA_MIN; lh <= LAMBDA_MAX + 1e-9; lh += 0.05) {
    for (let la = LAMBDA_MIN; la <= LAMBDA_MAX + 1e-9; la += 0.05) evalPair(lh, la);
  }
  // refine twice
  for (const [span, step] of [[0.06, 0.005], [0.007, 0.001]]) {
    const ch = bestH, ca = bestA;
    for (let lh = Math.max(LAMBDA_MIN, ch - span); lh <= Math.min(LAMBDA_MAX, ch + span) + 1e-9; lh += step) {
      for (let la = Math.max(LAMBDA_MIN, ca - span); la <= Math.min(LAMBDA_MAX, ca + span) + 1e-9; la += step) {
        evalPair(lh, la);
      }
    }
  }
  return { lh: bestH, la: bestA, err: bestErr };
}

// ---------- derived probabilities (from the joint goal distribution) ----------
function jointPMFs(lh, la) {
  return [nbinomCached(lh), nbinomCached(la)];
}

// distribution of total goals = convolution of the two team pmfs
function totalDist(pH, pA) {
  const out = new Float64Array(2 * MAX_G + 1);
  for (let i = 0; i <= MAX_G; i++) {
    const ph = pH[i];
    if (ph < 1e-14) continue;
    for (let j = 0; j <= MAX_G; j++) out[i + j] += ph * pA[j];
  }
  return out;
}

// Integer lines are Asian-style: Over L wins on total > L,
// Under L wins on total < L — exact L is a PUSH (refund), so
// neither side counts it as a win.
function totalOver(lh, la, line) {
  const td = totalDist(...jointPMFs(lh, la));
  let s = 0;
  for (let k = Math.floor(line) + 1; k < td.length; k++) s += td[k];
  return Math.min(1, Math.max(0, s));
}

function totalUnder(lh, la, line) {
  const td = totalDist(...jointPMFs(lh, la));
  let s = 0;
  for (let k = 0; k < Math.ceil(line) && k < td.length; k++) s += td[k];
  return Math.min(1, Math.max(0, s));
}

function totalOdd(lh, la) {
  const td = totalDist(...jointPMFs(lh, la));
  let odd = 0;
  for (let k = 1; k < td.length; k += 2) odd += td[k];
  return odd;
}

function bothScore(lh, la) {
  const [pH, pA] = jointPMFs(lh, la);
  let s = 0;
  for (let i = 1; i <= MAX_G; i++) {
    if (pH[i] < 1e-14) continue;
    for (let j = 1; j <= MAX_G; j++) s += pH[i] * pA[j];
  }
  return s;
}

// Generic sum over the joint score matrix: Σ pH[i]·pA[j]·fn(i,j).
// Every new market family is one predicate on this grid.
function matrixSum(lh, la, fn) {
  const [pH, pA] = jointPMFs(lh, la);
  let s = 0;
  for (let i = 0; i <= MAX_G; i++) {
    if (pH[i] < 1e-14) continue;
    for (let j = 0; j <= MAX_G; j++) {
      if (pA[j] < 1e-14) continue;
      s += pH[i] * pA[j] * fn(i, j);
    }
  }
  return s;
}

// P(total vs line AND both/neither scored) — combo market (id 36)
function comboProb(lh, la, line, over, bothYes) {
  const [pH, pA] = jointPMFs(lh, la);
  const Lmax = Math.ceil(line) - 1; // strict under bound (push-safe)
  if (bothYes) {
    let s = 0;
    for (let i = 1; i <= MAX_G; i++) {
      for (let j = 1; j <= MAX_G; j++) {
        const tot = i + j;
        if (over ? tot > line : tot < line) s += pH[i] * pA[j];
      }
    }
    return s;
  }
  // at least one team failed to score
  if (over) {
    const kmin = Math.floor(line) + 1;
    let s = 0;
    for (let j = kmin; j <= MAX_G; j++) s += pH[0] * pA[j];
    for (let i = kmin; i <= MAX_G; i++) s += pA[0] * pH[i];
    return s;
  }
  let s = 0;
  for (let j = 0; j <= Lmax; j++) s += pH[0] * pA[j];
  for (let i = 0; i <= Lmax; i++) s += pA[0] * pH[i];
  s -= pH[0] * pA[0]; // i=j=0 counted twice
  return Math.max(0, s);
}

// ---------- market helpers ----------
// cover = how many outcomes each result belongs to (DC =2, else1).
// Overround is inv/cover so "margin" stays meaningful.
function fairOf(outcomes, cover = 1) {
  const map = {};
  let inv = 0;
  for (const o of outcomes || []) {
    const od = parseFloat(o.odds);
    if (Number.isFinite(od) && od > 1.001) {
      map[String(o.id)] = { odds: od, inv: 1 / od };
      inv += 1 / od;
    }
  }
  if (inv <= 0) return { map: {}, overround: 0 };
  for (const id in map) map[id].fair = ((map[id].inv / inv) * cover);
  return { map, overround: inv / cover };
}

function familyOf(m) {
  const d = String((m && m.desc) || '');
  const id = String(m && m.id);
  if (/^1x2$/i.test(d) && !/2up/i.test(d)) return 'ANCHOR';
  if (/^double chance$/i.test(d)) return 'ANCHOR';
  if (/^draw no bet$/i.test(d)) return 'ANCHOR';
  if (/^over\/under$/i.test(d)) return 'OU';
  if (/^odd\/even$/i.test(d)) return 'ODDEVEN';
  if (/^gg\/ng$/i.test(d) || /^both teams to score$/i.test(d) || /^btts$/i.test(d)) return 'BTTS';
  if (/over\/under\s*&\s*gg\/ng/i.test(d)) return 'COMBO';
  if (/^asian handicap/i.test(d)) return 'AH';
  if (/^correct score$/i.test(d)) return 'CS';
  if (/^winning margin/i.test(d)) return 'WM';
  if (/^(home|away) team clean sheet$/i.test(d)) return 'SHEET';
  if (id === '19') return 'TEAMOU_H';
  if (id === '20') return 'TEAMOU_A';
  if (/^exact goals$/i.test(d)) return 'EXACT';
  if (/^goal range$/i.test(d)) return 'RANGE';
  if (/^teams to score$/i.test(d)) return 'TTTS';
  if (/^(home|away) team odd\/even$/i.test(d)) return 'TEAME';
  if (/^(home|away) team to win to nil$/i.test(d)) return 'NIL';
  if (/^1x2\s*&\s*gg\/ng$/i.test(d)) return 'RGGB';
  if (/^1x2\s*&\s*over\/under/i.test(d)) return 'ROU';
  if (/^double chance\s*&\s*gg\/ng$/i.test(d)) return 'DGGB';
  if (/^double chance\s*&\s*over\/under/i.test(d)) return 'DOU';
  if (/^(home team|draw|away)\s+or\s+(over|under)/i.test(d)) return 'OROU';
  if (/^(home team|draw|away)\s+or\s*gg$/i.test(d)) return 'ORGG';
  if (/^corners\s*-\s*over\/under$/i.test(d)) return 'CORNU';
  if (/^corners\s*-\s*1x2$/i.test(d)) return 'CORN1X2';
  if (/^match cards$/i.test(d)) return 'CARDS';
  return null; // promos, half-time markets (no HT score in results), etc. — not modeled
}

function lineOf(m) {
  const s = String((m && m.specifier) || '');
  const mm = s.match(/total=([\d.]+)/) || String((m && m.desc) || '').match(/([\d.]+)/);
  return mm ? parseFloat(mm[1]) : null;
}

// ---------- event scoring ----------
const scoreCache = new WeakMap();

function scoreEvent(ev) {
  if (!ev) return null;
  const hit = scoreCache.get(ev);
  if (hit) return hit;
  const res = computeScoreEvent(ev);
  scoreCache.set(ev, res);
  return res;
}

function computeScoreEvent(ev) {
  const markets = ev.markets || [];

  // anchor: fit lambdas to fair 1X2
  let fit = null;
  const m1 = markets.find((m) => /^1x2$/i.test(m.desc) && !/2up/i.test(m.desc));
  if (m1) {
    const f = fairOf(m1.outcomes);
    const oh = (m1.outcomes || []).find((o) => /^home$/i.test(o.desc));
    const od = (m1.outcomes || []).find((o) => /^draw$/i.test(o.desc));
    const oa = (m1.outcomes || []).find((o) => /^away$/i.test(o.desc));
    const fh = oh && f.map[String(oh.id)];
    const fd = od && f.map[String(od.id)];
    const fa = oa && f.map[String(oa.id)];
    if (fh && fd && fa && fh.fair > 0.01 && fd.fair > 0.01 && fa.fair > 0.01) {
      fit = fitLambdas(fh.fair, fd.fair, fa.fair);
    }
  }
  // corner/card model needs per-team rates from the stats feed (attached
  // by the pool refresh when the stats key + top-5 league are available)
  if (fit && ev.stats) fit = { ...fit, st: ev.stats };

  const picks = [];
  const margins = {}; // family -> [margin]
  for (const m of markets) {
    const fam = familyOf(m);
    if (!fam) continue;
    const cover = /double chance/i.test(m.desc) ? 2 : 1;
    const f = fairOf(m.outcomes, cover);
    const marg = f.overround - 1;
    // ignore degenerate markets (>25% "margin" = broken/dead odds)
    if (f.overround > 1.001 && marg <= 0.25) {
      (margins[fam] = margins[fam] || []).push(marg);
    }
    for (const o of m.outcomes || []) {
      if (Number(o.isActive ?? 1) === 0) continue;
      const odds = parseFloat(o.odds);
      const fm = f.map[String(o.id)];
      if (!fm || !Number.isFinite(odds) || odds < 1.01) continue;
      const fairP = fm.fair;
      let modelP;
      if (fam === 'ANCHOR') {
        modelP = fairP; // we anchor here — no edge claim on the anchor itself
      } else if (fit) {
        modelP = modelProb(m, o, fit, fam);
      } else {
        continue; // no fit → can't score derived markets
      }
      if (modelP == null || !Number.isFinite(modelP)) continue;
      picks.push({
        marketId: m.id,
        marketDesc: m.desc,
        specifier: m.specifier != null && String(m.specifier).length ? String(m.specifier) : null,
        outcomeId: o.id,
        outcomeDesc: o.desc,
        odds,
        fairP,
        modelP,
        edge: modelP - fairP,            // probability gap (pp)
        evPct: modelP * odds - 1,        // expected value per ₦1 staked
        family: fam,
      });
    }
  }

  const avgMargin = {};
  for (const fam in margins) {
    avgMargin[fam] = margins[fam].reduce((a, b) => a + b, 0) / margins[fam].length;
  }

  // Event-level tension: both sides of a two-way market always have
  // mirrored edges, so pooling them cancels to zero — measure the
  // median of OVER-direction picks only. If every line's Over leans
  // the same way vs the anchor, the model's total-goals LEVEL is off
  // for this event (e.g. youth leagues where 1X2 underprices goals).
  // That's model misspecification, not line-specific mispricing:
  // subtract it from same-direction picks, add it to the mirror side.
  const overEdges = picks
    .filter((p) => p.family !== 'ANCHOR' && /^over/i.test(String(p.outcomeDesc)))
    .map((p) => p.edge)
    .sort((a, b) => a - b);
  const bias = overEdges.length
    ? (overEdges.length % 2
        ? overEdges[(overEdges.length - 1) / 2]
        : (overEdges[overEdges.length / 2 - 1] + overEdges[overEdges.length / 2]) / 2)
    : 0;
  for (const p of picks) {
    if (p.family === 'ANCHOR') { p.bias = 0; p.edgeAdj = 0; continue; }
    const desc = String(p.outcomeDesc);
    const dir = /^over/i.test(desc) ? 1 : /^under/i.test(desc) ? -1 : 0;
    p.bias = bias;
    p.edgeAdj = p.edge - dir * bias;
  }

  return {
    lh: fit ? fit.lh : null,
    la: fit ? fit.la : null,
    fitErr: fit ? fit.err : null,
    bias,
    picks,
    avgMargin,
  };
}

function modelProb(m, o, fit, fam) {
  const { lh, la } = fit;
  if (fam === 'OU') {
    const L = lineOf(m);
    if (L == null) return null;
    return /^over/i.test(o.desc) ? totalOver(lh, la, L) : totalUnder(lh, la, L);
  }
  if (fam === 'ODDEVEN') {
    const pOdd = totalOdd(lh, la);
    return /^odd/i.test(o.desc) ? pOdd : 1 - pOdd;
  }
  if (fam === 'BTTS') {
    const pYes = bothScore(lh, la);
    return /^yes/i.test(o.desc) ? pYes : 1 - pYes;
  }
  if (fam === 'COMBO') {
    const L = lineOf(m);
    if (L == null) return null;
    const over = /^over/i.test(o.desc);
    const bothYes = /&\s*yes/i.test(o.desc);
    return comboProb(lh, la, L, over, bothYes);
  }
  // ---- mega-menu families (all read sums off the same score grid) ----
  const desc = String(o.desc);
  if (fam === 'AH') {
    const sm = String(m.specifier || '').match(/hcp=(-?[\d.]+)/) || String(m.desc || '').match(/Asian Handicap\s+(-?[\d.]+)/);
    if (!sm) return null;
    const base = parseFloat(sm[1]); // market line for the Home side
    const homeSide = /^home/i.test(desc);
    const line = homeSide ? base : -base; // "Away (+1.5)" inside the -1.5 market = away gets +1.5
    return matrixSum(lh, la, (h, a) => (homeSide ? h + line > a : a + line > h) ? 1 : 0);
  }
  if (fam === 'CS') {
    const sc = /^(\d{1,2})\s*:\s*(\d{1,2})$/.exec(desc);
    if (!sc) return null;
    const th = +sc[1], ta = +sc[2];
    return matrixSum(lh, la, (h, a) => (h === th && a === ta) ? 1 : 0);
  }
  if (fam === 'WM') {
    if (/^draw$/i.test(desc)) return matrixSum(lh, la, (h, a) => h === a ? 1 : 0);
    const wm = /^(home|away) by (\d)(\+)?$/i.exec(desc);
    if (!wm) return null;
    const sign = /^home$/i.test(wm[1]) ? 1 : -1;
    const n = +wm[2], plus = !!wm[3];
    return matrixSum(lh, la, (h, a) => {
      const d = (h - a) * sign;
      return plus ? (d >= n ? 1 : 0) : (d === n ? 1 : 0);
    });
  }
  if (fam === 'SHEET') {
    const homeSheet = /^home/i.test(m.desc);
    const p = matrixSum(lh, la, (h, a) => (homeSheet ? a === 0 : h === 0) ? 1 : 0);
    return /^yes/i.test(desc) ? p : 1 - p;
  }
  if (fam === 'TEAMOU_H' || fam === 'TEAMOU_A') {
    const L = lineOf(m);
    if (L == null) return null;
    const sideLH = fam === 'TEAMOU_H' ? lh : la;
    return /^over/i.test(desc) ? totalOver(sideLH, 0, L) : totalUnder(sideLH, 0, L);
  }
  if (fam === 'EXACT') {
    if (/\+$/.test(desc)) {
      const lo = parseInt(desc, 10);
      if (!Number.isFinite(lo)) return null;
      return matrixSum(lh, la, (h, a) => h + a >= lo ? 1 : 0);
    }
    const k = parseInt(desc, 10);
    if (!Number.isFinite(k)) return null;
    return matrixSum(lh, la, (h, a) => h + a === k ? 1 : 0);
  }
  if (fam === 'RANGE') {
    if (/^\d+\+$/.test(desc)) {
      const lo = parseInt(desc, 10);
      return matrixSum(lh, la, (h, a) => h + a >= lo ? 1 : 0);
    }
    const rr = /^(\d+)-(\d+)$/.exec(desc);
    if (!rr) return null;
    const lo = +rr[1], hi = +rr[2];
    return matrixSum(lh, la, (h, a) => (h + a >= lo && h + a <= hi) ? 1 : 0);
  }
  if (fam === 'TTTS') {
    const d2 = desc.toLowerCase();
    return matrixSum(lh, la, (h, a) => {
      const hs = h > 0, as = a > 0;
      if (d2 === 'none') return (!hs && !as) ? 1 : 0;
      if (d2 === 'only home') return (hs && !as) ? 1 : 0;
      if (d2 === 'only away') return (!hs && as) ? 1 : 0;
      if (d2.startsWith('both')) return (hs && as) ? 1 : 0;
      return 0;
    });
  }
  if (fam === 'TEAME') {
    const isHome = String(m.id) === '27';
    const wantOdd = /^odd/i.test(desc);
    return matrixSum(lh, la, (h, a) => (((isHome ? h : a) % 2) === 1) === wantOdd ? 1 : 0);
  }
  if (fam === 'NIL') {
    const isHome = /^home/i.test(m.desc);
    const p = matrixSum(lh, la, (h, a) => isHome ? (h > a && a === 0) ? 1 : 0 : (a > h && h === 0) ? 1 : 0);
    return /^yes/i.test(desc) ? p : 1 - p;
  }
  if (fam === 'RGGB') {
    const mm = /^(home|draw|away)\s*&\s*(yes|no)$/i.exec(desc);
    if (!mm) return null;
    const side = mm[1].toLowerCase(), needGG = mm[2].toLowerCase() === 'yes';
    return matrixSum(lh, la, (h, a) => {
      const res = side === 'home' ? h > a : side === 'draw' ? h === a : a > h;
      return (res && ((h > 0 && a > 0) === needGG)) ? 1 : 0;
    });
  }
  if (fam === 'ROU') {
    const L = lineOf(m);
    const mm = /^(home|draw|away)\s*&\s*(over|under)/i.exec(desc);
    if (L == null || !mm) return null;
    const side = mm[1].toLowerCase(), over = mm[2].toLowerCase() === 'over';
    return matrixSum(lh, la, (h, a) => {
      const res = side === 'home' ? h > a : side === 'draw' ? h === a : a > h;
      const t = h + a;
      const dirOk = over ? t > L : t < L; // integer-line push cells excluded (consistent with OU)
      return (res && dirOk) ? 1 : 0;
    });
  }
  if (fam === 'DGGB') {
    const mm = /^(home\/draw|home\/away|draw\/away)\s*&\s*(yes|no)$/i.exec(desc);
    if (!mm) return null;
    const dc = mm[1].toLowerCase(), needGG = mm[2].toLowerCase() === 'yes';
    const covers = (h, a) => dc === 'home/draw' ? h >= a : dc === 'home/away' ? h !== a : a >= h;
    return matrixSum(lh, la, (h, a) => (covers(h, a) && ((h > 0 && a > 0) === needGG)) ? 1 : 0);
  }
  if (fam === 'DOU') {
    const L = lineOf(m);
    const mm = /^(home\/draw|home\/away|draw\/away)\s*&\s*(over|under)/i.exec(desc);
    if (L == null || !mm) return null;
    const dc = mm[1].toLowerCase(), over = mm[2].toLowerCase() === 'over';
    const covers = (h, a) => dc === 'home/draw' ? h >= a : dc === 'home/away' ? h !== a : a >= h;
    return matrixSum(lh, la, (h, a) => {
      const t = h + a;
      const dirOk = over ? t > L : t < L;
      return (covers(h, a) && dirOk) ? 1 : 0;
    });
  }
  if (fam === 'OROU') {
    const L = lineOf(m);
    const tm = /^(home team|draw|away)\s+or\s+(over|under)/i.exec(m.desc);
    if (L == null || !tm) return null;
    const term = tm[1].toLowerCase(), over = tm[2].toLowerCase() === 'over';
    const p = matrixSum(lh, la, (h, a) => {
      const t = term === 'home team' ? h > a : term === 'draw' ? h === a : a > h;
      const tot = h + a;
      return (t || (over ? tot > L : tot < L)) ? 1 : 0;
    });
    return /^yes/i.test(desc) ? p : 1 - p;
  }
  if (fam === 'ORGG') {
    const tm = /^(home team|draw|away)\s+or\s*gg$/i.exec(m.desc);
    if (!tm) return null;
    const term = tm[1].toLowerCase();
    const p = matrixSum(lh, la, (h, a) => {
      const t = term === 'home team' ? h > a : term === 'draw' ? h === a : a > h;
      return (t || (h > 0 && a > 0)) ? 1 : 0;
    });
    return /^yes/i.test(desc) ? p : 1 - p;
  }
  // ---- corners & cards: need stats lambdas attached to fit (ev.stats) ----
  const st = fit.st;
  if (fam === 'CORNU') {
    const L = lineOf(m);
    if (L == null || !st) return null;
    return /^over/i.test(desc) ? totalOver(st.cH, st.cA, L) : totalUnder(st.cH, st.cA, L);
  }
  if (fam === 'CORN1X2') {
    if (!st) return null;
    return matrixSum(st.cH, st.cA, (h, a) => {
      if (/^home$/i.test(desc)) return h > a ? 1 : 0;
      if (/^draw$/i.test(desc)) return h === a ? 1 : 0;
      return a > h ? 1 : 0;
    });
  }
  if (fam === 'CARDS') {
    if (!st) return null;
    const min = parseInt(desc, 10);
    if (!Number.isFinite(min)) return null;
    return matrixSum(st.kH, st.kA, (h, a) => h + a >= min ? 1 : 0);
  }
  return null;
}

// ---------- slip-level scoring ----------
// Returns array aligned with legs: pick object or null (unscorable).
function scoreSlipLegs(legs, events) {
  const byId = new Map();
  for (const e of events || []) byId.set(e.eventId, e);
  return (legs || []).map((leg) => {
    if (!leg || leg.status !== 'resolved') return null;
    const ev = byId.get(leg.eventId);
    if (!ev) return null;
    const sc = scoreEvent(ev);
    return sc.picks.find(
      (p) =>
        String(p.marketId) === String(leg.marketId) &&
        String(p.outcomeId) === String(leg.outcomeId) &&
        (!leg.specifier || String(p.specifier) === String(leg.specifier))
    ) || null;
  });
}

// Correlation / self-cancel warnings for a slip's resolved legs.
function correlationFlags(legs) {
  const flags = [];
  const resolved = (legs || []).filter((l) => l && l.status === 'resolved');

  // same team involved in 2+ legs
  const teamLegs = new Map();
  for (const l of resolved) {
    for (const t of [l.home, l.away]) {
      if (!t) continue;
      if (!teamLegs.has(t)) teamLegs.set(t, new Set());
      teamLegs.get(t).add(l.eventId + '|' + l.marketId + '|' + l.outcomeId);
    }
  }
  for (const [team, set] of teamLegs) {
    if (set.size >= 2) flags.push(`${team} is involved in ${set.size} legs — they fail together`);
  }

  // same match, 2+ legs
  const evCount = new Map();
  for (const l of resolved) evCount.set(l.eventId, (evCount.get(l.eventId) || 0) + 1);
  const multi = [...evCount.values()].filter((n) => n >= 2).length;
  if (multi) flags.push(`${multi} match(es) have multiple legs — those legs move together`);

  // same tournament concentration
  const tourCount = new Map();
  for (const l of resolved) if (l.tournament) tourCount.set(l.tournament, (tourCount.get(l.tournament) || 0) + 1);
  for (const [tour, n] of tourCount) {
    if (n >= 4 && n >= resolved.length * 0.5) flags.push(`${n} legs from ${tour} — one league downturn hits hard`);
  }

  // self-cancelling pair: Over + Under on the same line/market/match
  const ouSide = new Map();
  for (const l of resolved) {
    if (!l.specifier || String(l.marketId) !== '18') continue;
    const side = /^over/i.test(String(l.pickLabel || '')) ? 'over'
      : /^under/i.test(String(l.pickLabel || '')) ? 'under' : null;
    if (!side) continue;
    const key = `${l.eventId}|${l.specifier}`;
    const prev = ouSide.get(key);
    if (prev && prev !== side) {
      flags.push(`Over + Under on the same line (${l.specifier}) — they cancel each other`);
    } else {
      ouSide.set(key, side);
    }
  }

  return flags;
}

// Board-wide median tension: the model's total-goals level sits a
// roughly constant offset from the market's (board median bias).
// Per-event "extreme tension" is measured RELATIVE to that norm.
const centerCache = new WeakMap();
function boardCenter(events) {
  if (!events || !events.length) return 0;
  const hit = centerCache.get(events);
  if (hit !== undefined) return hit;
  const bs = [];
  for (const ev of events) {
    const b = scoreEvent(ev).bias;
    if (Number.isFinite(b)) bs.push(b);
  }
  bs.sort((a, b) => a - b);
  const c = bs.length
    ? (bs.length % 2 ? bs[(bs.length - 1) / 2] : (bs[bs.length / 2 - 1] + bs[bs.length / 2]) / 2)
    : 0;
  centerCache.set(events, c);
  return c;
}

const REL_TENSION_GATE = 0.1; // |event bias − board median| beyond this = model unsure

// ---------- /build candidate generation ----------
// Rank every scorable pick by edge (mispricing), anchors last-resort.
// Confidence gate: scoreline bets (exact score, winning margin, exact/
// range goals) are auto-recommended ONLY from a model that has seen the
// board's1X2 — Poisson-vs-book gaps on26-way score markets are
// overconfidence artifacts, not researched edges. They stay fully
// available via text slips (user's choice), never auto-composed.
// CARDS too: ladder outcomes (3+/4+/…) plus fat-tail count math produce
// fake +EV on long steps — text-slip only; settlement comes from real
// counts via the stats feed either way.
const BUILD_EXCLUDED = new Set(['CS', 'WM', 'EXACT', 'RANGE', 'CARDS']);

function buildCandidates(events) {
  const cands = [];
  const center = boardCenter(events);
  for (const ev of events || []) {
    // SRL/virtual football: no real team form exists to model against
    if (/SRL|virtual/i.test(String(ev.tournament || ''))) continue;
    const sc = scoreEvent(ev);
    const extremeTension = Math.abs((sc.bias || 0) - center) > REL_TENSION_GATE;
    for (const p of sc.picks) {
      if (BUILD_EXCLUDED.has(p.family)) continue;
      // extreme anchor-vs-totals tension = model unreliable here:
      // keep anchors (fair by construction), drop derived "edges"
      if (p.family !== 'ANCHOR' && extremeTension) continue;
      if (p.odds < 1.3 || p.odds > 7) continue; // sane band
      // auto-builds need legs that actually come through: every leg must be
      // a model favorite (≥55%) — kills20%-model longshots that inflate
      // combined odds and sink the ticket (lottery floor was0.12)
      if (p.modelP < 0.55) continue;
      if (p.family !== 'ANCHOR' && (p.modelP > 0.94 || p.fairP > 0.97)) continue;
      // non-anchor picks must be positive EV in the model's own eyes
      if (p.family !== 'ANCHOR' && p.evPct <= 0) continue;
      // Cards use ladder outcomes (3+/4+/5+) whose normalized "fair" inflates
      // edge — rank those by real EV instead so they don't top the list
      const score = p.family === 'CARDS' ? p.evPct : p.edgeAdj;
      cands.push({ ev, p, score });
    }
  }
  // best value first; tie → higher conviction → longer odds (fewer legs)
  cands.sort((a, b) => b.score - a.score || b.p.modelP - a.p.modelP || b.p.odds - a.p.odds);
  return cands;
}

// ---------- /build composition ----------
// Round-robin across market families (variety), grow toward the
// target with best-value legs, and when the next leg would CROSS the
// target, choose the eligible leg that lands CLOSEST above it.
function composeToTarget(cands, target, maxLegs = 50) {
  const cap = Math.min(50, maxLegs);

  // round-robin: best of each family first, then second-best…
  const groups = new Map();
  for (const c of cands) {
    const f = c.p.family;
    if (!groups.has(f)) groups.set(f, []);
    groups.get(f).push(c);
  }
  const famKeys = [...groups.keys()].sort(
    (a, b) => (groups.get(b)[0] ? groups.get(b)[0].score : 0) - (groups.get(a)[0] ? groups.get(a)[0].score : 0)
  );
  const seq = [];
  let added = true;
  while (added) {
    added = false;
    for (const k of famKeys) {
      const g = groups.get(k);
      if (g.length) { seq.push(g.shift()); added = true; }
    }
  }

  const tourOf = (c) => (c.ev && c.ev.tournament) || 'Other';
  const tourCount = new Map();
  const used = new Set();
  const chosen = [];
  let product = 1;

  const eligible = (c, enforceTour) =>
    !used.has(c.ev.eventId) &&
    !(enforceTour && (tourCount.get(tourOf(c)) || 0) >= 8);

  const take = (c) => {
    chosen.push(c);
    used.add(c.ev.eventId);
    tourCount.set(tourOf(c), (tourCount.get(tourOf(c)) || 0) + 1);
    product *= c.p.odds;
  };

  const grow = (enforceTour) => {
    for (const c of seq) {
      if (product >= target || chosen.length >= cap) return;
      if (!eligible(c, enforceTour)) continue;
      if (product * c.p.odds < target) { take(c); continue; }
      // this leg would cross the target — find the best landing among
      // ALL eligible candidates (smallest overshoot, value as tiebreak)
      let best = null;
      for (const cand of seq) {
        if (!eligible(cand, enforceTour)) continue;
        const np = product * cand.p.odds;
        if (np < target) continue;
        if (!best || np < best.np || (np === best.np && cand.score > best.score)) {
          best = { c: cand, np, score: cand.score };
        }
      }
      if (best) take(best.c);
      return;
    }
  };

  grow(true);                 // pass1: tournament diversity cap
  if (product < target) grow(false); // pass2: relax the cap if short

  return { chosen, product, reached: product >= target };
}

// ---------- /stats board scan ----------
function scanBoard(events) {
  const all = [];
  const marginAcc = {};
  let modeled = 0, fitOk = 0, tensionCount = 0;
  const center = boardCenter(events);
  for (const ev of events || []) {
    const sc = scoreEvent(ev);
    if (sc.lh != null) {
      modeled++;
      if (sc.fitErr < 0.0005) fitOk++;
    }
    for (const fam in sc.avgMargin) {
      (marginAcc[fam] = marginAcc[fam] || []).push(sc.avgMargin[fam]);
    }
    const rel = Math.abs((sc.bias || 0) - center);
    const extremeTension = rel > REL_TENSION_GATE;
    if (extremeTension) tensionCount++;
    // recommendations demand a tighter level-trust than build/swap:
    // if the event's totals level disagrees with the board by >5pp,
    // the model's absolute probs (hence EV) aren't trustworthy there
    if (rel > 0.05) continue;
    for (const p of sc.picks) {
      if (p.family === 'ANCHOR') continue;
      if (p.edgeAdj < 0.005) continue;  // line must beat the event's own level
      if (p.evPct < 0.02) continue;     // model's own EV must clear +2%
      // conviction floor: no tail bets where model noise dominates
      if (p.modelP < 0.15 || p.modelP > 0.94) continue;
      if (p.fairP < 0.03 || p.fairP > 0.97) continue;
      all.push({ ev, p });
    }
  }
  // most profitable first (EV per stake) — safe now that tail bets
  // are filtered by the conviction floor
  all.sort((a, b) => b.p.evPct - a.p.evPct || b.p.edgeAdj - a.p.edgeAdj);
  const median = (arr) => {
    const s = [...arr].sort((x, y) => x - y);
    const n = s.length;
    if (!n) return 0;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  };
  const margins = {};
  for (const fam in marginAcc) margins[fam] = median(marginAcc[fam]);
  return {
    top: all.slice(0, 5),
    positiveCount: all.length,
    events: (events || []).length,
    modeled,
    fitOk,
    tensionCount,
    center,
    margins,
  };
}

module.exports = {
  poissonPmf,
  nbinomPmf,
  matchProbs,
  fitLambdas,
  totalOver,
  totalUnder,
  totalOdd,
  bothScore,
  comboProb,
  fairOf,
  familyOf,
  scoreEvent,
  boardCenter,
  scoreSlipLegs,
  correlationFlags,
  buildCandidates,
  composeToTarget,
  scanBoard,
};

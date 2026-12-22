'use strict';
// ============================================================
//  gemini.js — M4 optional AI layer (vision + language).
//  Two-brain design: Gemini only NORMALIZES messy input
//  (screenshots, long-tail text) into MUGEN's plain slip
//  language — the parser + math model (M1–M3) do ALL
//  resolution, scoring and booking. Every failure returns
//  { ok:false, reason } so the math brain keeps working.
// ============================================================

// Some hosts (Render included) resolve googleapis.com to IPv6
// first while the IPv6 route is broken → connection dies before
// any request goes out. Force IPv4 preference process-wide.
const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch { /* older node */ }

const MODEL_DEFAULT = 'gemini-3.8-flash'; // free tier, Google's recommended default
const FALLBACK_MODEL = 'gemini-3.5-flash-lite'; // if the default404s

function model() { return process.env.GEMINI_MODEL || MODEL_DEFAULT; }
// scrub copy-paste artifacts: surrounding quotes, spaces, newlines
function key() {
  return (process.env.GEMINI_API_KEY || '').trim().replace(/^["']+|["']+$/g, '').trim();
}
function enabled() { return Boolean(key()); }

async function callGemini(parts, { json = false, temp = 0.2 } = {}) {
  const k = key();
  if (!k) return { ok: false, reason: 'no-key' };
  const chain = [model()];
  if (chain[0] !== FALLBACK_MODEL) chain.push(FALLBACK_MODEL);

  for (let i = 0; i < chain.length; i++) {
    const m = chain[i];
    let res;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: temp,
            ...(json ? { responseMimeType: 'application/json' } : {}),
          },
        }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      const code = (e && e.cause && e.cause.code) || e.name || 'error';
      return { ok: false, reason: `net:${code}`.slice(0, 32) };
    }
    if (res.status === 429) return { ok: false, reason: 'quota' };
    if (res.status === 404 && i < chain.length - 1) continue; // model missing → try fallback
    if (!res.ok) return { ok: false, reason: `api-${res.status}` };
    let data;
    try { data = await res.json(); } catch { return { ok: false, reason: 'bad-json' }; }
    const text = (data.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '').join('').trim();
    if (!text) return { ok: false, reason: data.promptFeedback?.blockReason ? 'blocked' : 'empty' };
    return { ok: true, text };
  }
  return { ok: false, reason: 'api-404' };
}

// The contract with parser.js: only forms parseSegment understands.
const SLIP_PROMPT = `You convert football betting slips into MUGEN's plain line format — a language a strict parser reads.
Return ONLY the converted lines: no numbering, no bullets, no markdown, no commentary.
One pick per line. Use ONLY these line forms:
  TeamA win
  TeamA vs TeamB draw
  TeamA vs TeamB over 2.5
  TeamA vs TeamB under 1.5
  TeamA win or draw
  draw or TeamA
  TeamA dnb
  TeamA vs TeamB 12
  TeamA vs TeamB 1x
  TeamA vs TeamB x2
  append @1.85 at the end of a line when the input shows odds for that pick
Rules:
- Copy team names EXACTLY as they appear in the input (keep spelling and language).
- The order of the two teams does not matter.
- Skip any pick that cannot be expressed with the forms above (BTTS, correct score, corners, cards, player props, handicaps).
- If the input contains no usable picks, output nothing at all.
Example:
Input: Inter win / Lazio-Inter o2.5 @1.90 / BTTS yes
Output:
Inter win
Lazio vs Inter over 2.5 @1.90`;

// text or image → MUGEN slip language (parser-ready lines)
async function toSlipText({ text, imageB64 } = {}) {
  const parts = [];
  if (imageB64) parts.push({ inline_data: { mime_type: 'image/jpeg', data: imageB64 } });
  parts.push({ text: SLIP_PROMPT + (text ? `\n\nINPUT:\n${text}` : '\n\nINPUT: the attached screenshot of a betting slip') });
  const r = await callGemini(parts, { temp: 0 });
  if (!r.ok) return r;
  const clean = r.text.replace(/^```[a-z]*\n?|```$/gm, '').trim();
  return { ok: true, text: clean };
}

// /ask — plain-English questions with live board context
async function ask(question, context) {
  return callGemini([{
    text: `You are MUGEN's analyst inside a personal Telegram betting tool (single user, SportyBet, Nigeria).
Answer the QUESTION using the CONTEXT when relevant.
Rules: plain English, under 250 words, no markdown headers, no guarantees of wins, be honest when the data is thin, never invent stats that are not in the context.
CONTEXT (live scan of today's board):
${context}

QUESTION: ${question}`,
  }], { temp: 0.4 });
}

module.exports = { enabled, model, toSlipText, ask, SLIP_PROMPT };

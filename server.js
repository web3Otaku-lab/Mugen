// ============================================================
//  MUGEN — entry point.
//  1) A tiny HTTP server (status page + health check — Render
//     needs the process to bind a port).
//  2) The Telegram bot (long-polling loop).
//
//  Secrets come ONLY from environment variables:
//     TELEGRAM_BOT_TOKEN   (required for the bot to run)
//     PORT                 (set by Render automatically)
// ============================================================
'use strict';

const http = require('http');
const { Telegram } = require('./telegram');
const { handleUpdate, warmup } = require('./bot');
const gemini = require('./gemini');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const PORT = Number(process.env.PORT || 3002);
const startedAt = Date.now();

// ---------- status page ----------
function uptime() {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}h ${m}m ${sec}s`;
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MUGEN — bot status</title>
<style>
 body{background:#0b0d12;color:#eef1f7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
 display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
 .c{max-width:420px;padding:32px;text-align:center}
 .g{width:26px;height:26px;transform:rotate(45deg);background:linear-gradient(135deg,#a78bfa,#7c5cff);
 border-radius:6px;margin:0 auto 18px;box-shadow:0 0 20px rgba(167,139,250,.5)}
 h1{letter-spacing:6px;font-size:26px;margin:0}
 h1 span{color:#a78bfa}
 p{color:#8b93a7;line-height:1.7;font-size:14px}
 .ok{color:#3ddc97;font-weight:700}.off{color:#ffb454;font-weight:700}
 code{background:#161a24;padding:2px 7px;border-radius:6px;color:#a78bfa}
</style></head>
<body><div class="c">
 <div class="g"></div>
 <h1>MU<span>GEN</span></h1>
 <p>Personal slip assistant · status page</p>
 <p>status: ${TOKEN ? '<span class="ok">bot running 🟢</span>' : '<span class="off">token not set 🟡</span>'}</p>
 <p>uptime: ${uptime()}</p>
 <p>talk to it: <code>@Mugemsama_bot</code></p>
</div></body></html>`;

// ---------- AI self-test (M4): background ping to Gemini so /health
// reports whether the AI layer actually answers from this server.
// Never blocks the health endpoint (UptimeRobot depends on it).
let aiTest = { running: false, started: 0, result: null };
// Quota rule: passive /health hits (UptimeRobot, keep-alive) NEVER call
// Gemini — the free daily allowance belongs to the user. Only an explicit
// /health?aitest=1 runs a test, min60s apart.
function triggerAiTest(force) {
  if (!gemini.enabled()) { aiTest.result = { enabled: false }; return; }
  if (!force) return;
  if (aiTest.running) return;
  if (Date.now() - aiTest.started < 60000) return;
  aiTest.running = true;
  aiTest.started = Date.now();
  const t0 = Date.now();
  gemini
    .ask('Reply with only the word: ok.', 'Connectivity ping.')
    .then((r) => {
      aiTest.result = r.ok
        ? { enabled: true, ok: true, ms: Date.now() - t0, reply: String(r.text).slice(0, 24) }
        : { enabled: true, ok: false, ms: Date.now() - t0, reason: r.reason };
    })
    .catch((e) => { aiTest.result = { enabled: true, ok: false, reason: 'throw:' + String(e.message).slice(0, 40) }; })
    .finally(() => { aiTest.running = false; });
}

http
  .createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (path === '/health') {
      const force = /aitest=1/.test((req.url || '').split('?')[1] || '');
      triggerAiTest(force);
      const ai = !gemini.enabled()
        ? { enabled: false }
        : aiTest.result
          ? aiTest.result
          : { enabled: true, ...(aiTest.running ? { testing: true } : { untested: true }) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, token: !!TOKEN, uptime: uptime(), ai }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`MUGEN web → http://0.0.0.0:${PORT}`);
  });

// ---------- bot ----------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function runBot(tg) {
  console.log('MUGEN polling Telegram…');
  for (;;) {
    try {
      const updates = await tg.getUpdates(25);
      for (const u of updates) {
        tg.offset = u.update_id + 1;
        const what = u.message
          ? `msg from ${u.message.from && u.message.from.username ? '@' + u.message.from.username : u.message.from && u.message.from.first_name}: "${String(u.message.text || '[non-text]').slice(0, 60)}"`
          : u.callback_query
            ? `callback: ${u.callback_query.data}`
            : 'update';
        console.log('📥', what);
        try {
          await handleUpdate(u, tg);
        } catch (e) {
          console.error('handler error:', e.message);
        }
      }
    } catch (e) {
      const msg = String(e.message || '');
      if (e.code === 401 || /unauthorized/i.test(msg)) {
        console.error('❌ Invalid TELEGRAM_BOT_TOKEN — fix it in the environment variables.');
        return;
      }
      if (e.code === 409) {
        console.error('❌ Telegram conflict: another instance is polling with this token (old deploy still running?).');
        await sleep(10_000);
        continue;
      }
      console.error('poll error:', msg, '— retrying in 5s');
      await sleep(5000);
    }
  }
}

if (!TOKEN) {
  console.warn('⚠ TELEGRAM_BOT_TOKEN not set — web status only, bot dormant until you add it.');
} else {
  runBot(new Telegram(TOKEN)).catch((e) => console.error('fatal:', e));
  // Pre-fill fixtures cache: retry every 60s until upstream cools down
  (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await warmup();
        return;
      } catch (e) {
        console.error(`warmup attempt ${attempt} failed: ${e.message} — retrying in 60s`);
        await new Promise((r) => setTimeout(r, 60000));
      }
    }
  })();
}

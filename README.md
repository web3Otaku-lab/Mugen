# MUGEN 🧠

> Your personal Telegram slip assistant: send games as text → matched with live odds → **SportyBet booking code** in chat.

Bot: **@Mugemsama_bot** · Private use · zero dependencies · ₦0 to run

## Commands

| Command | What it does |
|---|---|
| `/slip <text>` (or just send text) | Parse → match live fixtures → show slip → **Get booking code** button |
| `/status` | Engine health (uptime, fixtures cache, pending slips) |
| `/help` | Usage |

Supported picks: team wins · over/under · double chance (1x, x2, 12) · draw · draw-no-bet

## Run

```bash
TELEGRAM_BOT_TOKEN=xxxx npm start   # → status page on :3002
```

| Env var | Required | Notes |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes (for bot) | From @BotFather — **never commit it** |
| `PORT` | set by Render | defaults to 3002 locally |

## Files

| File | Role |
|---|---|
| `server.js` | Entry: status/health HTTP server + Telegram polling loop |
| `bot.js` | Command router, /slip flow, booking flow |
| `telegram.js` | Minimal Telegram API client (long polling, buttons) |
| `parser.js` | Text → structured slip (ported from SLIPMATE) |
| `sportybet.js` | SportyBet client: fixtures + booking codes (ported, anonymous/non-staking) |

## Deploy

GitHub + Render (Frankfurt region recommended). Secrets → Render **Environment** tab, never the repo.

## Roadmap

- ✅ M1: bot alive (/slip + booking)
- ⬜ M2: slip surgery (/code, /merge, /cut, /build)
- ⬜ M3: math brain (probabilities, /swap, /stats)
- ⬜ M4: AI layer (Gemini free tier, screenshots, /ask)
- ⬜ M5: learning loop (/track, results, calibration)

Not affiliated with SportyBet. Never places bets. 18+.

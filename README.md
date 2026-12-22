# MUGEN 🧠

Personal Telegram slip assistant for SportyBet. Parses slips, reads/merges/cuts booking codes,
and scores everything with a goals model. **It prepares — you place the bet.**

## Commands

| Command | What it does |
|---|---|
| `/slip <text>` (or just send text) | Parse → match live fixtures → model-scored slip → **Get booking code** button |
| `/code ABC123` | Inspect any booking code: legs, odds, combined, expiry |
| `/merge ABC123 DEF456` | Combine codes into one (dedupes exact repeats) |
| `/cut ABC123 2 5` | Drop legs #2 and #5 → new code |
| `/swap ABC123` | Score every leg, replace the worst one — shows the math |
| `/build 1000` | Generate a slip with combined odds ≥ target |
| `/build 10 games [window]` | N best games instead of an odds target (one pick per game, value-ranked) |
| `/build 50 today` | Windows: `today` · `tomorrow` · `tonight` (to 02:00) · `week` |
| `/stats` | Model health, bookmaker margins, today's best edges |
| `/ask <question>` | Ask the AI about edges, odds, your tickets (Gemini free tier) |
| `/track` | Results feed: every booked code is auto-tracked → hit-rate, flat-stake P/L, calibration when matches finish |
| 📸 **send a screenshot** | AI reads the legs from any slip photo → model-scored → booking button |
| `/status` | Engine health (uptime, fixtures cache, pending slips) |
| `/help` | Usage |

Supported picks: team wins · over/under · double chance (1x, x2, 12) · draw · draw-no-bet

## The math brain (`model.js`)

- **Anchor:**1X2 market (sharpest) → fit Negative-Binomial goal lambdas per team
  (variance ≈1.4× mean — plain Poisson fakes "Under" edges in mismatch games)
- **Derived markets** (O/U lines, Odd/Even, GG combos) get model probabilities →
  **edge = model vs market's de-vigged fair prob**
- Integer O/U lines are Asian-style (Under2 wins on0-1, pushes on exactly2)
- Double Chance de-vigged with cover factor2 (outcomes overlap)
- **Event tension:** if every line leans the same way vs the anchor, the model's
  totals LEVEL is off for that event — bias-adjusted out; extreme cases excluded
- Honest limits: market-consistency model, not a crystal ball — hit-rate calibration
  arrives with the M5 results feed

## Run

```bash
TELEGRAM_BOT_TOKEN=xxxx npm start   # → status page on :3002
# optional (M4): GEMINI_API_KEY=xxxx enables screenshots + /ask
```

## Files

| File | Role |
|---|---|
| `server.js` | Entry: HTTP status/health + starts polling, boot warmup |
| `bot.js` | Command router + all commands (/slip, surgery, /swap, /stats, /build) |
| `telegram.js` | Minimal Telegram API client (long polling, buttons) |
| `parser.js` | Text → structured slip (ported from SLIPMATE) |
| `sportybet.js` | SportyBet client: fixtures + booking codes + code reader (anonymous/non-staking) |
| `model.js` | The math brain: NB goals fit, edges, tension, board scan |
| `gemini.js` | M4 AI layer: screenshots/text → MUGEN language (optional; math brain unaffected) |
| `track.js` | M5 results feed: auto-tracking, score settlement, honest stats (hit-rate, P/L, calibration) |

## Deploy

GitHub + Render (Frankfurt region recommended). Secrets → Render **Environment** tab, never the repo.

## Roadmap

- ✅ M1: bot alive (/slip + booking)
- ✅ M2: slip surgery (/code, /merge, /cut, /build + date windows)
- ✅ M3: math brain (NB model, edges, /swap, /stats)
- ✅ M4: AI layer (Gemini: screenshots, /ask, natural language)
- ✅ M5: learning loop (/track auto-tracking, results feed, calibration)

Not affiliated with SportyBet. 18+. Personal use.

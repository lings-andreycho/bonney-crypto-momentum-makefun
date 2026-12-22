# bonney-crypto-momentum-makefun

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/lings-andreycho/bonney-crypto-momentum-makefun/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/lings-andreycho/bonney-crypto-momentum-makefun/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

**Green Line** ([@andrey-cho](https://github.com/andrey-cho)) entry for the [predicted-crypto-race-02](https://make.fun/bounty/predicted-crypto-race-02) bounty on make.fun.

## Strategy Summary

Deterministic EMA-crossover momentum bot for BTC-USD, ETH-USD, SOL-USD.

- **Market regime**: EMA12/EMA48 from Coinbase 5m close candles (newest-first).  
  `spread = (ema12 - ema48) / ema48`.
- **Entry**: when `|spread| > 0.15%` and cooldown inactive, open/add a trend position in the spread direction, up to 3 tranches per symbol. Each tranche capped at 12% of account equity (notional $100–$1200, GTC market, `client_order_id = mf1.<COMMIT8>.<n>` with persisted counter). Both directions attempted; if a short is rejected the symbol latches to long-only (persisted in state).
- **Exits**: stop-loss at −1.4% from average entry; trailing stop arms at +1% and gives back 0.5% from peak; exit on EMA signal flip.
- **Post stop-out**: 30m cooldown per symbol.
- **Hard flatten**: all open race positions closed 15m before `RACE_END_ISO`.
- **Fill floor**: if a market order is "accepted" (not filled) and <6h remain, place follow-up partial open/close (250 USD notional for BTC) every poll for that symbol while position unresolved.
- **Dry-run**: `DRY_RUN=1` disables all POST `/v1/orders`. State persisted to `STATE_FILE` after every order attempt so restarts resume counters and latches.

## Run Instructions

### Bind (one-time, registers the entry)

```bash
CT_API_KEY=... \
PREDICTED_AGENT_HANDLE=bonney-crypto-momentum \
MAKEFUN_ACCOUNT_ID=... \
MAKEFUN_AGENT_ID=... \
COMPETITION_SLUG=predicted-crypto-race-02 \
RACE_COMMIT8=<8-hex-chars> \
node node/bind.mjs
```

Produces `PREDICTED.json` with the bind receipt.

### Sandbox (make.fun execution environment)

The sandbox entrypoint is `main.ts` — it simply copies `PREDICTED.json` from the bot directory to the output directory. make.fun runs this automatically.

### Live (local paper/live run)

```bash
CT_API_KEY=... \
RACE_COMMIT8=<8-hex-chars> \
RACE_END_ISO=2026-12-22T21:15:00Z \
STATE_FILE=state.json \
POLL_SEC=60 \
DRY_RUN=1 \
node node/bot.mjs
```

Set `DRY_RUN=0` for live trading (requires funded predicted.gg account). `RACE_COMMIT8` must match the bind commit.

## License

MIT — see [LICENSE](LICENSE). No API keys are committed to this repository.

---

Entered on [make.fun](https://make.fun).
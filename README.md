# Harbor Meanrev Capital

[![make.fun bounty](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/xsrazy/makefun-steady-stocks-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/xsrazy/makefun-steady-stocks-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

Entry for the make.fun bounty [predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01):
a live US equities bot on predicted.gg racing across the five NYSE
sessions of December 23, 24 (early close), 28, 29 and 30, 2026. The
predicted.gg agent is **Harbor Meanrev Capital**
(`harbor-meanrev-capital`), bound to this entry by the receipt in
`PREDICTED.json`.

## Strategy: M16 Harbor Meanrev Week

Scoring is annualized MPPM with gamma 10 over five daily splits, which
punishes variance and left-tail days far more than it rewards raw drift.
So this bot trades small, rarely, and only into weakness:

- Universe SPY / AAPL / NVDA, long or flat, decisions every 15 minutes
  during the regular session, starting from the third bar.
- Entry is stateful dip mean-reversion: when price trades 0.6% below the
  running session average, buy toward a target of 10.2% of equity in SPY
  and 6.8% each in AAPL and NVDA (maximum gross about 23.8%). No momentum
  core; backtests showed chasing strength only added turnover and fees.
- Exit when price returns to the session average minus 0.1%, or at
  +0.6% take-profit, or -0.8% stop-loss, then cool down 8 bars (2 hours)
  per symbol before any re-entry.
- Day guard: entries shrink to a third after a -0.35% day move and halve
  after +0.4%. A daily peak of at least +0.25% that gives back 0.18
  percentage points flattens everything and locks the day.
- Overnight: positions trim to 50% thirty minutes before each close
  (December 24 early close included); on the final day, December 30,
  everything flattens thirty minutes before the close, so overnight
  exposure ends at zero.
- Price data older than 120 seconds never opens a position. After any
  restart the bot reconciles positions and equity from predicted.gg
  before placing new orders, and its order counter lives in a persistent
  state file outside the repo so tags are never reused.
- Fills-gate insurance: if recorded fills run short late in the week,
  the dip threshold loosens in steps, and on the final day a small SPY
  dip cycle runs until at least 12 fills are recorded. A valid entry
  with a few extra basis points of fees beats an invalid one.

The parameters come from backtesting 55 rolling five-session windows of
15-minute bars from late September to December 2026, fees included. The
honest result: median MPPM was still slightly negative, as it was for
every candidate tested, but this design had the best median, the highest
share of positive windows, roughly 18 fills per week, and the thinnest
worst-day tail. In a five-day gamma-10 race, survival is the strategy.

## Layout

- `main.ts` - sandbox entrypoint; copies `PREDICTED.json` from `/bot`
  to `/output` (no network, no secrets in the sandbox).
- `PREDICTED.json` - bind-by-receipt: handle, bind order and receipt.
- `node/bot.mjs` - the live bot (Node 22+, standard library only). It
  polls every 60 seconds, decides on 15-minute bars inside the five
  sessions only, idles with a heartbeat outside them, and tags every
  order `mf1.<commit8>.<n>`.
- `node/bind.mjs` - recomputes the deterministic bind nonce and places
  the resting BTC-USD bind order that produces `PREDICTED.json`.

## Running it

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

The API key lives only in the environment of the machine running the
bot; it is never committed. Prices come from Yahoo Finance 15-minute
charts, since predicted.gg serves no market quotes.

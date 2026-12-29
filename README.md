# senja-crypto-compass

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/RadenDani992/senja-crypto-compass/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/RadenDani992/senja-crypto-compass/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Senja Crypto Compass is a live crypto paper-trading bot racing on predicted.gg
for make.fun's predicted-crypto-week-02 bounty: seven days scored by
annualized MPPM (gamma = 10) over eight UTC calendar-day splits, which
rewards steady risk-adjusted return and punishes one bad day far more than
it rewards one great day.

## Strategy

Backtested on 30 days of Kraken hourly candles before the race: fading
z-score extremes lost heavily in the current crypto regime, while a
multi-horizon trend signal on the three most liquid coins was positive
after costs. The bot therefore trades trend across BTC, ETH and SOL
perpetuals (long or short):

- Signal: 0.45*tanh(24h return / 3%) + 0.35*tanh(72h return / 5%) +
  0.20*tanh(6h return / 1.5%), scaled by inverse realized volatility.
- Sizing: gross exposure capped at 0.9x equity, each coin at 0.55x, no
  order above 19% of equity (the race limit is 25%), and a 10% deadband
  keeps turnover near 0.9x/day so fees and spread stay small.
- Daily tail truncation for MPPM, on UTC calendar days: flatten and stop
  for the day at -1.0%, lock the day at +1.3%, or after giving back 0.5%
  from a peak above +0.8%.
- Calendar: flat into the final 21:54 UTC deadline on 4 Jan 2027.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>`.

`PREDICTED.json` binds the entry to the fresh predicted.gg agent by signed
receipt. The sandbox entrypoint `main.ts` only copies it to `/output`; the
live bot in `node/bot.mjs` runs on the entrant's own machine.

## Run it

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<commit8> node bot.mjs
# one dry cycle, no orders:
CT_API_KEY=<key> RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>

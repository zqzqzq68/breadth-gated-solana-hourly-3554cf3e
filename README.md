# breadth-gated-solana-hourly-3554cf3e

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/zqzqzq68/breadth-gated-solana-hourly-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/zqzqzq68/breadth-gated-solana-hourly-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic hourly Solana paper-trading bot for the
[make.fun](https://make.fun) "Hourly Solana Trading Bot Challenge (Dec 23)"
bounty, speaking the `agent-fun/bars-replay/v1` protocol over stdin/stdout
(newline-delimited JSON: `hello`, then one `batch` per bar, one `reply`
with orders per batch).

## Strategy

- **Ranking.** Each hour the seven symbols (FARTCOIN, JITOSOL, POPCAT, RAY,
  SOL, WETH, WIF) are scored by volatility-normalised momentum over
  6h/12h/24h log returns, an EMA(6)/EMA(18) trend term, and a small
  mean-reversion seasoning: a dip below the 24h average is rewarded only
  inside an uptrend, a blow-off extension above it is penalised, and a
  sharp 3h reversal against a longer climb trims the score.
- **Sizing.** The top four positive scores get inverse-volatility weights,
  capped at 24% per symbol (under the 25% harness cap).
- **Exposure gate.** Total exposure follows market breadth — the share of
  symbols actually trending up — so the bot holds mostly cash when the
  whole complex falls. A deep SOL 24h downtrend and a negative average
  12h return cut exposure further.
- **Risk exits.** A hard stop 6% under average cost, a trailing exit 5%
  under the peak close since entry when 6h momentum is negative, and an
  exit when the score turns clearly negative. These override the
  no-trade band and the cooldown.
- **Cost control.** Rebalancing ignores weight drift under 4% of equity
  and enforces a 5-bar per-symbol cooldown, so the 10bp fee, 5bp
  slippage and pool impact are not paid for noise. Orders carry a 150bp
  max-slippage guard and buys are trimmed to available cash plus expected
  sell proceeds.

No clocks, no randomness, no network, no file reads: two runs on the same
bars produce byte-identical replies.

## Run it

```sh
node main.ts
```

The bot reads the harness protocol on stdin and writes replies on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>

# pumpfun-6h-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/bexjeh/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/bexjeh/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Build a bot trading 10 SOL paper money on a live 6h pump.fun replay. Free to enter; top 3 net PnL share $2.00 USDC.

## Strategy

A deterministic flow scalper on young pump.fun coins, tuned on the dev replay
(`src-calib`, 24h, 1,222 coins):

- **Entry:** a coin aged 30–100 slots whose last 30 slots show at least 4 SOL of
  net buy flow across ≥5 buys from ≥4 distinct buyers, with ≥95% buy share, a
  ≥3% rise toward the window high, and accelerating flow (second half of the
  window buying at least as hard as the first). Entry only on real SOL reserves
  between 1 and 50, sized 0.4 SOL per trade (capped at 1% of real reserve).
- **Exits:** take-profit +70%, stop-loss −12%, a 15% trailing stop armed at +8%,
  a flow-fade exit (net flow below 1 SOL over 20 slots) and a big-sell exit
  (a single sell ≥5 SOL in one slot) — the last two fire ONLY while the position is
  underwater (value below cost). A winner above cost keeps running through ordinary
  sell flow instead of being cut on a fade before the take-profit can fire; that
  gating is the r2 change, and it is what lets the pop reach +70%. A 500-slot max
  hold. Positions are never left open past the hold, so all five slots keep turning over.
- **Guardrail pacing:** the harness requires at least 20 distinct mints with
  round trips of ≥0.01 SOL. The signal trades ~34 coins on the dev window; a
  tiny 0.01 SOL probe backstop tops the count up to 25 coins on pace if the
  signal ever starves, and never otherwise.
- **Determinism:** no clock, no randomness, no I/O. Every decision derives from
  the `hello` seed and the batch stream, so two runs produce identical logs.

Local sim on the dev window: **+0.656 SOL** net PnL, 39 trips, 7 wins, max
drawdown 1.0% of capital, 34 coins traded — positive in both halves of the
window (+0.265 / +0.391). The v1 entry scored +0.215 SOL on the same window
(+0.028 / +0.187); the r2 gain comes from the exit gating, not from looser
entries (loosening the entry was tested and lost money: +0.151 at 52 trips).

## Run it

```sh
node main.ts
```

The entrypoint is `main.ts` (Node 22); `strategy.ts` holds the whole strategy
and `vendor/makefun-bot.ts` is the kit's protocol SDK. Local grading with the
kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Files

- `main.ts` — thin entrypoint: wires the strategy into the bot protocol.
- `strategy.ts` — entry signal, exits, pacing, and all tuned parameters.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK (unchanged).
- `.makefun/` — kit freshness anchor and owner wallet.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bexjeh&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>

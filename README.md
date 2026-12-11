# makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Ldz177/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Ldz177/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun replay. It buys the dip on coins that already proved
demand: real reserve at least 10 SOL, price 8-25% below its peak, at least 22 slots old,
and short-window inflow turning back up with several distinct buyers. The per-order cap
(1% of real reserve) makes single buys tiny, so it pyramids the cap every few slots while
inflow confirms, bounded by position value versus the coin's reserve (scaled by signal
strength) so the exit does not eat the gain. Exits are a
+12% take-profit, a 17% trailing stop from the peak, and a hard stop; a drawdown brake
liquidates before the 50% guardrail can break, and a pacing rule keeps the 20-coin
round-trip guardrail on schedule. Fully deterministic, no network, no clock, no randomness.

## Run it

Node 22.18+ runs the TypeScript as-is:

```
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout (hello/batch/done in, one reply
per batch out). Strategy parameters live in `strategy.ts` (`DEFAULT_PARAMS`); the SDK shim
is vendored byte for byte in `vendor/makefun-bot.ts`.

<sub>Entered on [make.fun](https://make.fun/?ref=Ldz177&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>

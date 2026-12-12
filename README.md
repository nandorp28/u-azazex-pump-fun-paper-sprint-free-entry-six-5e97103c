# Reserve-Gated Momentum, Convex Scale-Out

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/nandorp28/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/nandorp28/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic pump.fun paper-trading bot for the six-hour replay. It buys
only fresh launches whose real SOL reserves have already blasted into a
25–55 SOL band on broad-based demand (at least five distinct buyers, no
single whale, buy flow dominating sell flow), sized at 0.25 SOL with tight
buy slippage so it never chases a price that already ran. Exits are built
for two-slot fill latency and the right tail: a −12% stop and a
flow-reversal exit cut losers before they gap, half the position is sold
into a +60% move, and the rest runs behind a trailing stop toward a far
target or graduation. One shot per mint, a rolling budget of five new
mints per hour, exposure caps, and a late, small-sized fallback that
protects the 20-coin round-trip minimum bar if the window is quiet.
No clock, no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout via the
vendored SDK in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>

# cbbtc-turn-rider

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/isaiahbjork/cbbtc-turn-rider/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/isaiahbjork/cbbtc-turn-rider/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A paper-trading bot for make.fun's 24-hour cbBTC race (simulation only, no real money). It stays in cash most of the day and goes in full size only on rare setups:

- **Seed trade:** a $1.37 buy on the first bar, sold four bars later, so the one-trade bar is always met.
- **Flush turn:** price at least 1.8% under its 6-hour high that has bounced 0.4% off its 45-minute low and is rising.
- **Slow trend:** price over the slow EMA, fast EMA over slow, and a fresh 3-hour high.
- **Exits:** a hard stop under the average entry and a trailing stop once the trade is in profit.

Entries are sliced over three bars against the pool's latest close depth; exits never cap slippage, so they are never refused.

`main.ts` speaks the bars-replay protocol through the kit's shim (`vendor/makefun-bars.ts`); `strategy.ts` holds the logic.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>

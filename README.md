# Pump.fun 6H Paper Sprint Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2).
New to make.fun? Join via [this referral](https://make.fun/r/mgwpv082).

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness:
it reads `hello` / `batch` lines (slot, events, marks, fills, account)
on stdin and answers each batch with one reply carrying its orders.
Paper money only — no real funds are traded.

## Strategy

- Buy only the first real demand on a brand-new coin: age under ~3
  minutes, real reserve roughly 1.2–4 SOL, flow over the last 45s at
  least ~85% buys from several wallets with no single wallet
  dominating, creator has bought meaningfully and has not sold, and
  the price is not already rolling over versus ~30s ago.
- Small size near the 0.01 SOL guardrail minimum (fees and slippage
  eat young-coin flow); pyramid adds only into proven winners whose
  reserve — and thus the harness order cap — has grown.
- Exits: take-profit +18%, trailing stop after +30%, stop-loss −18%,
  12-minute time stop, dead-flow exit, immediate exit if the creator
  sells or the curve completes, and flat before the 6h window ends.
- Filters relax in pace-based stages so the 20-coin round-trip
  guardrail is met with buffer, and new entries stop after a loss
  budget is spent.

## Run

Requires Node 22.18+ (TypeScript runs as-is):

```sh
node main.ts
```

It speaks the harness line protocol on stdin/stdout; grade it locally
with the competition kit's `grade-local` command.

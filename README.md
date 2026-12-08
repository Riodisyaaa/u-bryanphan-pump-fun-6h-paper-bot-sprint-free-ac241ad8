# Pump.fun 6H Paper Bot Sprint — Probes + Big-Fish Bot

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, harness `agent-fun/replay/v2`, ranked by `net_pnl`).
Paper money only: 10 SOL capital, max 5 open positions, no shorts, no leverage.

## Strategy

Two legs.

**Probes (the guardrails, as cheap as possible).** The run must end with at least
20 distinct mints, each with a ≥ 0.01 SOL round trip. A probe buys 0.02 SOL of a
liquid coin (real SOL ≥ 3) and sells the whole position as soon as the buy lands —
a round trip of about 4–6 slots, costing roughly the two tx fees plus the 1.25%
curve fee each way (~0.0007 SOL). Thirty probes, paced by block time over the 6 h
window, buy the guardrails for ~0.02 SOL total.

**Big fish (the upside).** The dev data shows the opening seconds are a trap for
buyers: a buy decided after a trade fills 2 slots later at a median +16% above the
decision price, and ~70% of early entries then fall 10% or more, so trend-following
small entries lose on every parameter set tried. What survives the latency is size:
coins whose real SOL reserve reaches 50 SOL are the serious ones — they got there
on sustained buying, their prices move slowly enough that a 2-slot fill lands near
the decision price, and from there they either run on toward the 85 SOL migration
threshold or fade. The bot buys 0.5 SOL (the 1% size cap at 50 SOL real) the first
time a coin's real reserve reaches 50 SOL, one entry per coin ever, and exits whole
on take-profit +50%, stop-loss −20%, or a 1000-slot maximum hold. On the dev
window this leg is +0.93 SOL over 28 coins (11 wins at +50%, 16 losses at −20%);
the sample is small and neighbouring thresholds are worse, so this is a
high-variance bet, not a proven edge — it is kept because the prize pays only for
a positive net PnL, and this leg is the one with a real chance of landing there.

Fully deterministic: no clock, no randomness, no I/O, no environment reads — every
decision is a pure function of the batches seen so far, so the two harness
executions produce byte-identical action logs.

## Files

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's bot SDK shim, vendored byte for byte
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Bounty

https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

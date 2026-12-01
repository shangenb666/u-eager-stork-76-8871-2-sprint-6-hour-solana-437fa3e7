# Surge Rider — strategy notes

## What it trades

The bot trades 10 SOL of paper money on a replay of pump.fun bonding-curve
events (CreateEvent / TradeEvent / CompleteEvent) under the
`agent-fun/replay/v2` protocol. It only ever buys (no shorts, no leverage) and
never holds more than 5 positions at once. It is a scalper, not an investor:
every position is opened and closed within a few slots.

## Entry: the strongest tapes only

A coin becomes buyable when all of these hold on its recent tape (45 slots):

- it is at least 200 slots old, so the launch dump has had time to happen;
- its real SOL reserve sits between 1 and 120 SOL (liquid enough to enter,
  not so large that a 10 SOL bankroll cannot move it);
- at least 8 buy trades from at least 8 distinct wallets, with net inflow
  (buys minus sells) of at least 2 SOL — the tape must be broad and strong;
- the price rose 25%–100% across the window and sits within 5% of the
  window high;
- the newer half of the window brought in more net SOL than the older half
  (the buying is accelerating, not fading);
- no single buyer accounts for more than 60% of the window's buy SOL
  (one whale is not the whole story).

## Sizing: one small ticket, once per coin

Every entry is a single 0.04 SOL buy, and each coin is entered at most once.
The sweep behind these numbers showed that adding into positions, raising
the stake, and re-entering a coin all lost money: a bigger buy moves the
bonding-curve price against the buyer, and re-entries buy back into tapes
that have already spent their follow-through. Every buy is also capped at
1% of the coin's real SOL reserve (the harness cap) and by total exposure
(6 SOL at cost across all positions).

## Exits: the clock is the exit

A position is sold about 4 slots after the buy is decided, whatever the
price did. Two backstops can exit it sooner: a 10% stop loss against cost,
and the creator selling any tokens. There is no take-profit, no trailing
stop, and no flow-fade exit — the sweep showed they only cut the right
tail that pays for the losers.

Close value is the bonding-curve payout for selling the whole position
(tokens × virtual SOL / (virtual tokens + tokens)), minus the 1.25%
curve fee and the transaction fee — so the stop loss compares what the
sale would actually return against what the buy cost, fees included.

## Guardrail pacing

The competition requires round trips of at least 0.01 SOL on at least 20
coins and a maximum drawdown of 50%. On a quiet stretch the bot opens tiny
0.012 SOL probe round trips (buy, sell as soon as the buy lands) on liquid
coins, paced against 30 coins / 300 fills over the first 4 hours of block
time, so the run clears the bar even if the momentum signal stays quiet.

## Determinism

No clock, no environment, no randomness. Every decision is a pure function
of the batches the harness feeds in, and iteration runs over
insertion-ordered maps, so two executions produce identical action logs.

## Costs

Every order pays the curve fee (95 bps protocol + 30 bps creator) plus a
fixed transaction fee (5,000 + 100,000 lamports). A 0.04 SOL round trip
therefore costs about 0.0012 SOL, roughly 3% of the stake — the whole game
is keeping the gross edge above that: the dev run's gross PnL is about
+0.03 SOL over 213 round trips, so fees are what stand between the bot
and break-even.

## Tuning

The settings above were chosen by sweeping the dev window (24 hours of
pump.fun data, 1222 coins) with 30+ parameter sets graded locally, plus
forward-return analysis of the dataset itself. The findings, in order:

- Forward returns after a momentum trigger are negative at every horizon
  except the first few slots (about +1% at +5 slots, falling to −15% at
  +1000 slots), so holds must be a few slots long.
- Launch entries look great at recorded prices but lose once the 2-slot
  fill latency on both legs is accounted for — the pump happens before
  the buy fills.
- Loose momentum settings lost 1.2–2.8 SOL; the strict entry with a long
  hold lost 0.38 SOL; shortening the hold to 4 slots and requiring a 25%
  rise cut that to 0.19 SOL; one entry per coin and a 0.04 SOL stake cut
  it to 0.14 SOL (107 coins, 213 round trips, 12% win rate, 1.4%
  maximum drawdown) — better than the kit's own sniper baseline at
  0.46 SOL. Raising the stake scaled the loss (own price impact on the
  bonding curve), so the stake stays small.
- The dev score is still negative: the bot loses about 0.14 SOL on the
  dev window, all of it fees. The prize needs a net PnL above 0, so this
  entry bets on the final 6-hour window containing a stronger tape than
  the dev window did — the top 3 coins already make 56% of the gains,
  and one extra runner would flip the sign.

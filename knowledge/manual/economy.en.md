---
title: Pi_COİN Virtual Economy, Fictional Stock Exchange & Chance Games Guide
tags: pi_coin, pi, economy, wallet, daily, transfer, notification, market, exchange, stock, dividend, order, circuit breaker, games, coinflip, slots, blackjack, rocket, mines, wheel, slice, lottery, ticket number, duel, scratch, kazikazan, rtp, verify, provably fair, bankrupt, bankruptcy, recovery, payout cap, self limit, limit, pnl, investment advice, gambling advice
lang: en
audience: public
updated: 2026-12-09
---

## What is Pi_COİN? (Closed-Loop Virtual Game Currency)
- **Pi_COİN** (short `Pi`, symbol `🪙`) is exclusively a **virtual game currency** for the Piyade community.
- It has **no real-world value**, is **not a real cryptocurrency**, and has **no affiliation with the "Pi Network" cryptocurrency**.
- There is **no feature** to buy, cash out, withdraw, or convert Pi_COİN into real money, Robux, accounts, or anything of external value.
- All balances are whole integers (fees and payouts round down). Every balance change is recorded in an append-only double-entry ledger.
- Accounts open automatically on first use with a **5,000 Pi** starting balance (registered, non-suspended/non-banned members only).

## Wallet, Daily Reward, Help Package, Transfers & Notifications (/pi)
- **`/pi balance`**: Shows wallet, portfolio, net worth, Profit/Loss windows (Today / 7d / Total — **starting 5,000 Pi capital and transfers are excluded from P/L**; Today counts games + exchange realized/unrealized change + rewards − fees/taxes since `00:00 Europe/Istanbul`), and daily streak (ephemeral anywhere). If you set an optional self-limit, your own limit line is shown; otherwise no limit line appears.
- **`/pi daily`**: Gives **1,000 Pi** base + streak bonus (`+100 Pi/day`, capped at `+1,000 Pi`, 36h grace period), resetting daily at `00:00 Europe/Istanbul`. Command channel only (<#1559316204030533722>).
- **`/pi help-package`** (`/pi yardim`): If net worth is below **200 Pi**, grants **500 Pi** once every 24 hours — a primary recovery path after bankruptcy.
- **`/pi send <user> <amount>`**: Min `10 Pi`, `5%` fee (min `1 Pi`), daily cap `5,000 Pi`, pair daily net cap `10,000 Pi`, 60s cooldown (amounts `> 1,000 Pi` require 2-step confirmation; **new members `< 24h` cannot transfer** as an anti-draining safeguard). Command channel only (<#1559316204030533722>).
- **Transfer Notification:** Recipients receive an account-tagged website notification (`transfer.received`). If the recipient is a **Discord member**, a short mention note (`💸 sender -> recipient: amount Pi`) is posted in <#1559316204030533722> and **auto-deletes after 2 minutes**. If the recipient is a **Google (website) member**, nothing is posted to Discord — website notification only.
- **`/pi leaderboard`**: Net worth leaderboard only (weekly/monthly; zero gambling-profit leaderboard). Use **`/pi privacy`** to hide your name.

## Economy Commands & Where to Use Them
- **`/pi`**: Wallet, daily, help-package, transfer, leaderboard, history, optional self-limit, and privacy (`daily`, `send`, `leaderboard` in <#1559316204030533722> only; others ephemeral anywhere).
- **`/market` (`/borsa`)**: Fictional exchange for 24 Piyade assets (`buy`, `sell`, `order` in <#1559316204030533722> only; read-only views ephemeral anywhere).
- **`/games` (`/sans`)**: **9 provably fair chance games** (playable subcommands in <#1559316204030533722> only; `info` and `verify` ephemeral anywhere).
- **`/economy` (`/ekonomi`)**: Strictly restricted to the **Developer** role (internal details are not public).
- **Website Exchange Panel**: Available at {{SITE}}/borsa with live charts, portfolio, orders, news, and all 9 games on the same account.
- **Exchange News Channel**: Fictional market headlines and global events are posted automatically in <#1579253490583085076> (and can also be read via `/market news` or {{SITE}}/borsa).

## How the Fictional Exchange Works (/market & No Investment/Gambling Advice)
- **100% Fictional & Random:** All 24 listed tickers (`PYDH`, `TACM`, `BCNG`, `RYLB`, `SCKE`, `KASS`, `ZRHS`, `BLKP`, `NSNO`, `SLNM`, `KRYH`, `CAYB`, `DNCH`, `LGSP`, `PXLF`, `MEMK`, `RKTG`, `KPKT`, `EJDE`, `ALTF`, `PTLC`, `P10X`, `EVRN`, `HZBN`) are fictional Piyade game assets. Prices update every 15 seconds via a cryptographically secure random engine and user trades do not manipulate prices.
- **No Investment or Gambling Advice:** Piyade AI **never predicts fictional stock movements and never gives investment or gambling advice**. If asked *"Which stock will go up?"*, *"What should I buy?"*, or *"Which game guarantees a win?"*, Piyade AI explains that both the fictional market and chance games run on cryptographic randomness and cannot be predicted, though it can explain the rules.
- **Proportional Ownership:** Investing amount `A` at price `P` buys `A / P` proportional micro-units; if the price doubles your value doubles, if it halves your value halves, and you can sell anytime.
- **Fees, Profit Tax & Limits:** `0.5%` trade fee (min `1 Pi`) on buy & sell; `2%` virtual profit tax ONLY on realized positive gains when selling (no tax on losses). Minimum trade `10 Pi`; max position `50,000 Pi` and `60%` of net worth (`25%` on Tier 3); 10s cooldown.
- **Orders, Dividends & Circuit Breaker:** Up to `10` active orders (`limit_buy`, `limit_sell`, `stop_loss`, `take_profit`, 7-day TTL). Weekly dividends pay every **Sunday 20:00 Europe/Istanbul**. Circuit breaker clamps ticks to `±6%` and halts an asset for `2 minutes` if it moves `±20%` within 15 minutes. `TACM` is a negative-beta safe haven, `HZBN` accrues `+0.15%/day`, and `PYDH` gently reflects anonymous server activity (`±1.5%/day`).

## 9 Provably Fair Chance Games, Bet-Up-To-Wallet, Bankruptcy & Payout Cap (/games)
- Every game uses cryptographic randomness (`crypto`) and **HMAC-SHA256 provably fair** derivation. Results are NEVER biased by balance, history, streak, role, or user ID. A SHA-256 commit hash is shown at round start; the server seed is revealed at round end and independently verifiable via **`/games verify <round-id>`**.
- **Bet Up To Wallet Balance:** There are **no fixed per-game max bet caps** and no new-member game bet cap. Minimum bet is `10 Pi` (Lottery ticket `100 Pi`, Scratch selected ticket `25/50/100/250 Pi`), and maximum bet is **your full wallet balance**. Keywords `%25`, `%50`, `half`, and `all` (full wallet) are supported. Technical cooldown between rounds is `2s`, max 1 active round per game (2 total).
- **Bankruptcy Rule (`BANKRUPT`) & Recovery Paths:** The single general gameplay blocker is **bankruptcy**: if your wallet balance is below the chosen game's minimum bet (`10 Pi` general, `100 Pi` Lottery, selected Scratch ticket price, `10 Pi` Duel), you are bankrupt for that game and cannot place a bet. Portfolio value does not count toward wallet balance. Recovery paths:
  1. Claim your daily reward (**`/pi daily`**),
  2. Check the help package (**`/pi help-package`** — 500 Pi every 24h when net worth `< 200 Pi`),
  3. Spin the free daily wheel (**`/games free-wheel`** — 50–500 Pi with zero bet, works even when bankrupt),
  4. Sell assets from your exchange portfolio (**`/market sell`**).
- **Economy-Protecting Payout Cap (`5,000,000 Pi`):** No single round pays more than **`5,000,000 Pi`** (`ECONOMY.MAX_PAYOUT_PER_ROUND`; Scratch keeps its `100,000 Pi` cap). Whenever a bet could theoretically exceed the cap, a start-of-round notice states *"You can win at most 5,000,000 Pi on this bet"*. In Crown Rocket, effective max multiplier and auto-cashout cap adjust accordingly; in Mines, the multiplier ceiling adjusts automatically.
- **Optional Self-Limit (`/pi limit`):** There is **no default daily loss limit** (OFF by default). Members who wish to set one can run `/pi limit amount:<value>` and remove it **instantly with zero delay** via `/pi limit remove:true`.
- **Games & Target RTPs:**
  1. **🪙 Coin Flip (`coinflip`):** Min `10 Pi`, bet up to wallet, `47.5%` win chance, `2.0x` gross payout (**95% RTP**). Shows landed face (`🪙 HEADS` / `👑 TAILS`) and `✅ Correct` / `❌ Missed` after a 3-frame animation.
  2. **🎰 Piyade Slots (`slots`):** Min `10 Pi`, bet up to wallet, 3 reels (triples & pairs, up to `250x`), **93% target RTP**.
  3. **🃏 Blackjack (`blackjack`):** Min `10 Pi`, bet up to wallet, 6 decks, dealer hits soft 17, 6:5 Blackjack, Double on first two cards (button disabled if wallet cannot cover the 2nd bet), No Split/Insurance, 21 vs 21 Push, ties at 17–18 go to dealer (**94–96% basic-strategy RTP**).
  4. **🚀 Crown Rocket (`rocket`):** Min `10 Pi`, bet up to wallet, `1000x` cap (effective max multiplier & auto-cashout capped to the `5,000,000 Pi` payout cap), strict server clock (no lag compensation), auto-cashout supported (**95% RTP**).
  5. **💎 Mines (`mines`):** Min `10 Pi`, bet up to wallet, `4×4` grid (`2–8` mines), rising multiplier capped to the `5,000,000 Pi` payout cap (**95% RTP**).
  6. **🎡 Crown Wheel (`wheel` & `free-wheel`):** Fixed **48-slice** deterministic layout (`v1`, no adjacent identical multipliers, high multipliers spread out). Paid wheel min `10 Pi`, bet up to wallet, `0x–25x` (**92% RTP**, ~`45%` `>=1x`); proof verification covers `sliceIndex`. **Daily Free Wheel (`/games free-wheel`)**: same 48-slice layout, 1 free no-bet spin/day (`50–500 Pi`, works even when bankrupt).
  7. **🎟️ Weekly Lottery (`lottery`):** `100 Pi`/ticket, max `20`/week for draw fairness, tickets get sequential weekly numbers (**`#0001`...**). Drawn **Sunday 21:00 Europe/Istanbul** (`85%` pool: `60%`/`20%`/`5%`, `15%` to Treasury; rolls over if `<3` tickets). **Prizes are paid automatically to winners’ wallets** (`payoutMode: 'auto'`, no claim required), with personal 8-week history and instant draw result notifications (`lottery.result`).
  8. **⚔️ Duel (`duel`):** Min `10 Pi`, bet up to wallet, 50/50 fair draw, `5%` pool fee to Treasury, 10m offer TTL (auto-refund). Anti-abuse / cheat protection limits: max **`30` duels/day** per account and **`100,000 Pi`** daily net pair flow cap. **Duel Notifications:** If the recipient is a **Discord member** (whether challenged from Discord or website), a mention card with `[✅ Accept]` `[✖️ Decline]` buttons is posted in <#1559316204030533722> and updated with buttons removed once resolved/expired. If the recipient is a **Google (website) member**, nothing is posted to Discord — website notification only. Cross-platform acceptance is single-lock safe.
  9. **🎫 Piyade Scratch (`scratch` / `kazikazan`):** **`/games scratch <ticket>`** (fixed ticket prices: **`25`, `50`, `100`, `250 Pi`** with autocomplete). `3×3` symbol grid + `1` **Multiplier** (`1x 62%`, `2x 25%`, `3x 10%`, `5x 3%`). 8 symbols: 👑 Crown (`1000x`, multiplier-exempt), 7️⃣ Seven (`250x`), 🥓 Bacon (`50x`), 🚂 Train (`10x`), 🔥 Fire (`5x`), 🛡️ Shield (`2x`), 🪙 Pi (`1x`), 🍀 Clover (`0.5x`). Matching **exactly 3 identical symbols** wins that tier (no other symbol appears 3+ times; losing tickets have at most 2 of any symbol, with zero artificial near-miss inflation). Payout `floor(price × tier × mult)`, capped at **`100,000 Pi`**, target **91% RTP**. Server-side hidden reveal (`reveal` cells `0–8`, `mult`, or `all`); unrevealed cells never leak. Unfinished tickets **auto-complete after 10 minutes** or on bot restart (no refund gaming).
- **Session Recovery:** Unfinished rounds recover automatically and fairly on timeout or bot restart (Blackjack auto-Stand, Rocket server-clock settle, Mines auto-cashout if ≥1 tile opened or full refund if 0, Scratch auto-complete).

## Economy, Exchange & Chance Games FAQ (40+ Questions)
1. **Is Pi_COİN real money?** No. It is virtual game currency with zero real-world value and cannot be sold or converted to cash or Robux.
2. **Is Pi_COİN related to Pi Network?** No, it has zero affiliation with the Pi Network cryptocurrency.
3. **What is the starting balance?** New accounts open automatically on first use with 5,000 Pi.
4. **How do I claim daily Pi?** Use `/pi daily` in <#1559316204030533722> once per day (resets at 00:00 Europe/Istanbul).
5. **How does the daily streak bonus work?** Consecutive daily claims add +100 Pi per day (up to +1,000 Pi) within a 36-hour grace window.
6. **What happens when I go bankrupt and how can I recover?** If your wallet balance is below the game's minimum bet (`10 Pi` general, `100 Pi` Lottery, selected Scratch ticket price), you are bankrupt (`BANKRUPT`) and cannot play. Recover via `/pi daily`, `/pi help-package` (500 Pi every 24h if net worth `< 200 Pi`), `/games free-wheel` (50–500 Pi free spin), or by selling exchange portfolio assets.
7. **How do I transfer Pi?** Use `/pi send <user> <amount>` in <#1559316204030533722> (min 10 Pi, 5% fee, 5,000 Pi daily cap).
8. **Why can't new members transfer? Are new members capped in games?** Transfers are locked for the first 24 hours after registration to prevent account draining. There is no new-member bet cap in chance games.
9. **Can I hide from the leaderboard?** Yes, run `/pi privacy` to opt out (you will also appear as Anonymous in lottery announcements).
10. **Which stock will go up or which game guarantees a win?** Both the fictional exchange and chance games run on cryptographic randomness; I cannot predict outcomes or give investment/gambling advice, though I can explain the rules.
11. **Are the exchange companies real?** No, all 24 assets are fictional Piyade-themed game instruments.
12. **How does proportional ownership work?** Investing A at price P gives A / P micro-units; if price doubles your holding doubles, if it halves your holding halves.
13. **What are the exchange fees and taxes?** 0.5% trade fee (min 1 Pi) on buy and sell, plus 2% virtual tax only on realized positive profit when selling.
14. **Is there tax on a losing sale?** No, the 2% profit tax only applies to positive gains.
15. **What is a circuit breaker halt?** If an asset moves ±20% in 15 minutes, trading pauses for 2 minutes; single ticks are clamped to ±6%.
16. **How do limit and stop-loss orders work?** Place up to 10 orders (7-day TTL) via `/market order`; funds are not locked until triggered.
17. **When do dividends pay?** Dividend-paying assets distribute weekly every Sunday at 20:00 Europe/Istanbul.
18. **Where is the website exchange panel?** Visit {{SITE}}/borsa for live charts, portfolio, orders, news, and games.
19. **What makes TACM and HZBN special?** TACM is a negative-beta safe haven that tends to resist market panics; HZBN is a fictional bond accruing +0.15%/day.
20. **How does server activity affect PYDH?** Anonymous server-wide online/voice activity gently nudges PYDH by at most ±1.5%/day.
21. **Are chance games rigged per user?** No. Outcomes derive strictly from provably fair HMAC-SHA256; balance, streak, role, or user ID never affects odds.
22. **How do I verify a round?** Run `/games verify <round-id>` after the round ends to verify the SHA-256 commit and revealed server seed.
23. **What is the maximum bet in chance games?** Min `10 Pi`, max **your entire wallet balance** (`all`, `half`, `%25`, `%50`). Fixed ticket prices remain for Scratch (`25/50/100/250 Pi`) and Weekly Lottery (`100 Pi`, max 20/week).
24. **What is the max payout and RTP of Piyade Slots?** Triple Crown (👑) pays 250x (subject to the `5,000,000 Pi` round payout cap); target RTP is 93%.
25. **What are the Blackjack rules?** 6 decks, dealer hits soft 17, 6:5 Blackjack, Double on first two cards (disabled automatically if wallet lacks the 2nd bet), no split/insurance, 21 vs 21 Push, 17–18 ties go to dealer (94–96% RTP).
26. **Is there lag compensation in Crown Rocket, and how does the payout cap apply?** No, server clock is authoritative (late clicks lose). On large bets, the `5,000,000 Pi` per-round payout cap automatically sets the effective max multiplier and auto-cashout ceiling, shown at round start.
27. **What happens if I disconnect during Mines?** If at least 1 safe tile was opened, it auto-cashes out at the current multiplier; if 0 tiles were opened, your bet is refunded.
28. **Can I spin the daily free wheel when bankrupt?** Yes, `/games free-wheel` requires zero bet and works even when your wallet is `0 Pi` (50–500 Pi reward).
29. **When is the Weekly Lottery drawn and what is rollover?** Drawn every Sunday at 21:00 Europe/Istanbul; if fewer than 3 tickets were sold, tickets and pool roll over to next week.
30. **What if a Duel offer expires and what are the anti-abuse caps?** Unanswered duel offers expire after 10 minutes and auto-refund the challenger. Bets can go up to your wallet balance; anti-abuse caps allow up to `30` duels/day per account and `100,000 Pi` daily net flow per pair.
31. **How does the optional self-limit (`/pi limit`) work?** There is no default limit (OFF by default). You can optionally set a personal daily loss limit via `/pi limit amount:<value>` and remove it **instantly** (zero delay) with `/pi limit remove:true`.
32. **What is the per-round payout cap?** To protect the virtual economy, any single round payout is capped at **`5,000,000 Pi`** (`100,000 Pi` for Scratch). When a bet can reach the cap, a start-of-round notice states the maximum possible win.
33. **Who can use `/economy` (`/ekonomi`)?** `/economy` is strictly restricted to the **Developer** role.
34. **How does Piyade Scratch (`/games scratch`) work and what are ticket prices?** Choose a `25`, `50`, `100`, or `250 Pi` ticket. Matching exactly 3 identical symbols on the `3×3` grid wins that tier (`0.5x–1000x`), multiplied by the `1x–5x` Multiplier (Crown `1000x` is multiplier-exempt), capped at `100,000 Pi`, target `91%` RTP.
35. **What happens if I don't finish a Scratch ticket within 10 minutes?** Unfinished Scratch tickets auto-complete after 10 minutes (or on bot restart), revealing all cells and paying any winnings (no refund).
36. **How many slices does Crown Wheel have?** Crown Wheel uses a fixed deterministic 48-slice layout (`v1`) with no adjacent identical multipliers; proof verification also checks `sliceIndex`.
37. **How do Weekly Lottery ticket numbers and payouts work?** Tickets receive sequential weekly numbers (`#0001`...), and prizes are automatically credited to winners' wallets right after the draw.
38. **When are Duel and Transfer notifications posted in Discord?** If the recipient is a Discord member, a mention notice posts in <#1559316204030533722> (Accept/Decline buttons for duels; 2-minute auto-deleting note for transfers). Google (website) recipients get website notifications only, with zero Discord messages.
39. **Are starting balance or transfers included in Today's P/L?** No. Starting 5,000 Pi capital and member transfers are excluded from Profit/Loss; Today counts only games, exchange realized/unrealized change, rewards, and fees/taxes since `00:00 Europe/Istanbul`.
40. **Does my exchange portfolio stop me from being bankrupt in games?** No. Bankruptcy checks only your wallet balance; selling portfolio assets puts Pi back in your wallet so you can play again.

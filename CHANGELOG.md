# Changelog

Each version is a git tag (`git show v0.3.0`). Dates are when the version was tagged.

## v0.3.1 (2026-12-10)

Fixes from the first real-money test of the new tokens ($25 in, $24.64 out, 1.4% all-in):
- A swap no solver will quote right now is tried again automatically for about four minutes before a retry button shows. In the test, WIF and BOME failed once this way and needed a manual retry.
- The retry button no longer races the automatic runner ("This swap is already submitted"), and errors clear once the buy finishes.
- Large token amounts show as 12,260 BOME, not 1.226e+4.
- A newly listed token's backtest says its history appears within a day, and recovers minutes after its prices are stored instead of a day later.
- Portfolio labels which P&L counts the sell value and which the market value.

## v0.3.0 (2026-12-10)

**35 more crypto tokens, and you see the cost before you trade.**

- 35 tokens 1Click already holds in NEAR Intents:
  - Chain coins: AVAX, ADA, TRX, LTC, BCH, XLM, APT, DASH, POL, MON, XPL, STRK, ARB, OP, BERA, ALEO
  - DeFi: LINK, UNI, AAVE, ASTER, VVV, KNC, COW, INX, KAITO, AURORA, RHEA
  - Memes: SHIB, PENGU, TURBO, WIF, BOME, SPX, TRUMP
  - Gold: XAUT
- A listing check (`scripts/vet-tokens.ts`). Every token must:
  - buy and sell back through 1Click within 5% at $50
  - have a price from two exchanges, or from a deep DEX pool with 90+ days of history
  - pass a contract safety check
- Thin tokens get a largest buy. A bag's maximum buy follows from those limits and its weights.

  | Token | Largest buy |
  |---|---|
  | WIF | $50 |
  | SPX, COW, BERA | $100 |
  | TRUMP, TURBO, KAITO | $250 |
- Every buy is checked before it runs: each token must be sellable straight back, or the buy is blocked.
- The buy review shows the swap cost per token and what you'd get selling straight away.
- The sell panel shows a live quote, with the cost against market per token. Selling stays off while a token can't be sold.
- RHEA, AURORA and BOME are priced from their main DEX pool.
- A quote that 1Click answers with "no liquidity" is tried once more.
- Payouts refuse an Ethereum address on Starknet, where 1Click would accept it (withdrawals and sells).
- Creators: a Creators leaderboard on Explore, rank numbers on ranked tabs, buyers and volume per creator.

## v0.2.1 (2026-11-24)

The license changes to the Business Source License 1.1 (see LICENSE and README). No code changes.

## v0.2.0 (2026-11-24)

Everything after the judged hackathon version (tag `hackathon-submission`):
- gifts
- agents that trade
- public treasury bags
- sources for agent-made bags
- untradeable assets shown in the builder
- the security update: keys kept in the browser, checks before every signature, payout approval, logout everywhere, race fixes, security headers
- price caching
- display fixes

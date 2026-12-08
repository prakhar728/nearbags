// Approved asset list (spec Q4: fixed list, curated).
// Every asset here quoted at < 1.5% cost via 1Click on 2026-11-09 and has a reference ticker with price history.
// Excluded on purpose: AGGon (5.6% cost), Ondo portfolio tokens (MAG7X, BRAIN, YLD*, BLK*: no reference history),
// USDon (no liquidity), native BTC (nep141:btc.omft.near had no liquidity; nBTC is used instead).

export type AssetKind = "stock" | "etf" | "crypto" | "stable" | "meme";

/** Where an asset's swaps run. Everything trades through 1Click except meme coins, which swap on Rhea's DCL pools. */
export type Venue = "oneclick" | "rhea";

/** Rhea DCL route for a meme coin: the token contract, its main DCL pool against wNEAR, and where its price history lives. */
export interface RheaRoute {
  token: string; // NEP-141 contract id (no "nep141:" prefix)
  pool: string; // DCL pool id "<token>|wrap.near|<fee>"
  geckoPool: string; // GeckoTerminal pool address, for daily candles
  pinnedCodeHash?: string; // upgradable contracts: the code we checked. A change pauses buys.
  transferFeeView?: boolean; // the contract has get_config().transfer_fee_pips (justhoot launchpad tokens)
}

export interface Asset {
  id: string; // our stable id, e.g. "TSLA"
  name: string;
  kind: AssetKind;
  intentsAssetId: string; // NEAR Intents token id held in basket accounts
  decimals: number;
  refTicker: string; // reference price ticker (stocks: exchange ticker; crypto: base symbol)
  chainNote?: string; // where "withdraw as tokens" delivers
  minLegUsd: number; // smallest single swap solvers quoted (measured 2026-11-09 pre-market) + ~20% margin. Preflight is still the final check.
  venue?: Venue; // default "oneclick"
  rhea?: RheaRoute; // set for venue "rhea"
  homeChain?: string; // 1Click chain the token itself lives on: "withdraw as tokens" sends it there unchanged
  coingeckoId?: string; // logo, and the fallback price source
  // Thin tokens: the largest single swap that round-tripped (buy, then sell back) at ≤ 5% cost when listed
  // (scripts/vet-tokens.ts). Caps how much one buy puts into this asset, so a holder can always sell back in one go.
  maxLegUsd?: number;
  // Tokens no exchange lists: price them from their main DEX pool on their home chain (GeckoTerminal network id and
  // pool address, as DexScreener and GeckoTerminal both name it) instead of Binance/Coinbase/Kraken.
  pool?: { network: string; address: string };
}

// "Withdraw as tokens" (spec §5.6): which 1Click asset and chain each holding leaves Intents as. Verified 2026-11-09
// with dry quotes (same-token withdrawals). Stocks go to BNB Chain as the Ondo token itself.
export const WITHDRAW: Record<string, { assetId: string; chain: string }> = {
  BTC: { assetId: "nep141:btc.omft.near", chain: "btc" },
  ETH: { assetId: "nep141:eth.omft.near", chain: "eth" },
  SOL: { assetId: "nep141:sol.omft.near", chain: "sol" },
  NEAR: { assetId: "nep141:wrap.near", chain: "near" },
  ZEC: { assetId: "nep141:zec.omft.near", chain: "zec" },
  XRP: { assetId: "nep141:xrp.omft.near", chain: "xrp" },
  DOGE: { assetId: "nep141:doge.omft.near", chain: "doge" },
  SUI: { assetId: "nep141:sui.omft.near", chain: "sui" },
  BNB: { assetId: "nep245:v2_1.omni.hot.tg:56_11111111111111111111", chain: "bsc" },
  USDC: { assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", chain: "near" },
};
export function withdrawTarget(a: Asset): { assetId: string; chain: string } {
  // Meme coins aren't on 1Click: they leave Intents unchanged, straight to a NEAR account (an ft_withdraw intent).
  if (a.venue === "rhea") return { assetId: a.intentsAssetId, chain: "near" };
  if (a.homeChain) return { assetId: a.intentsAssetId, chain: a.homeChain };
  return WITHDRAW[a.id] ?? { assetId: a.intentsAssetId, chain: "bsc" };
}

const ondo = (id: string, name: string, kind: "stock" | "etf", bnbAddr: string, minLegUsd: number): Asset => ({
  id,
  name,
  kind,
  intentsAssetId: `nep141:bnb-${bnbAddr}.omdep.near`,
  decimals: 18,
  refTicker: id,
  chainNote: `Ondo ${id}on on BNB Chain`,
  minLegUsd,
});

export const ASSETS: Asset[] = [
  ondo("AAPL", "Apple", "stock", "0x390a684ef9cade28a7ad0dfa61ab1eb3842618c4", 12),
  ondo("AMZN", "Amazon", "stock", "0x4553cfe1c09f37f38b12dc509f676964e392f8fc", 12),
  ondo("CRCL", "Circle", "stock", "0x992879cd8ce0c312d98648875b5a8d6d042cbf34", 12),
  ondo("GOOGL", "Alphabet", "stock", "0x091fc7778e6932d4009b087b191d1ee3bac5729a", 12),
  ondo("HOOD", "Robinhood", "stock", "0x19601179a60f55ff6636f5d1a8b6671053bd60a8", 32),
  ondo("INTC", "Intel", "stock", "0xa528caaa2f96090e379d43f90834c75df54d6e74", 12),
  ondo("META", "Meta", "stock", "0xd7df5863a3e742f0c767768cdfcb63f09e0422f6", 32),
  ondo("MRVL", "Marvell", "stock", "0x1501ec83ffef405b4331cc4f73277a40fb0c627d", 32),
  ondo("MSFT", "Microsoft", "stock", "0x6bfe75d1ad432050ea973c3a3dcd88f02e2444c3", 32),
  ondo("NVDA", "Nvidia", "stock", "0xa9ee28c80f960b889dfbd1902055218cba016f75", 12),
  ondo("TSLA", "Tesla", "stock", "0x2494b603319d4d9f9715c9f4496d9e0364b59d93", 12),
  ondo("SPY", "S&P 500 ETF", "etf", "0x6a708ead771238919d85930b5a0f10454e1c331a", 32),
  ondo("QQQ", "Nasdaq 100 ETF", "etf", "0x0cde6936d305d5b34667fc46425e852efd73559a", 12),
  ondo("GLD", "Gold ETF", "etf", "0xfa9a1e901085e269f6d428f79cd5252d8b919344", 32),
  ondo("IAU", "Gold ETF (iShares)", "etf", "0xcb2a0f46f67dc4c58a316f1c008edef5c2311795", 32),
  ondo("SLV", "Silver ETF", "etf", "0x8b872732b07be325a8803cdb480d9d20b6f8d11b", 32),
  ondo("SGOV", "0-3M T-Bill ETF", "etf", "0xc008c5f579ec1450f20099c39f587547e27c7523", 32),
  ondo("TIP", "TIPS Bond ETF", "etf", "0x2ac26ec236df5d1d2ad1a6dd4e448a90e45dc35d", 35),
  ondo("TLT", "20Y+ Treasury ETF", "etf", "0xf69e40069ac227c11459e3f4e8a446b3401616b6", 32),

  { id: "BTC", name: "Bitcoin", kind: "crypto", intentsAssetId: "nep141:nbtc.bridge.near", decimals: 8, refTicker: "BTC", chainNote: "Bitcoin", minLegUsd: 3 },
  { id: "ETH", name: "Ether", kind: "crypto", intentsAssetId: "nep141:eth.omft.near", decimals: 18, refTicker: "ETH", chainNote: "Ethereum", minLegUsd: 3 },
  { id: "SOL", name: "Solana", kind: "crypto", intentsAssetId: "nep141:sol.omft.near", decimals: 9, refTicker: "SOL", chainNote: "Solana", minLegUsd: 3 },
  { id: "NEAR", name: "NEAR", kind: "crypto", intentsAssetId: "nep141:wrap.near", decimals: 24, refTicker: "NEAR", chainNote: "NEAR", minLegUsd: 3 },
  { id: "ZEC", name: "Zcash", kind: "crypto", intentsAssetId: "nep141:zec.omft.near", decimals: 8, refTicker: "ZEC", chainNote: "Zcash", minLegUsd: 3 },
  { id: "XRP", name: "XRP", kind: "crypto", intentsAssetId: "nep141:xrp.omft.near", decimals: 6, refTicker: "XRP", chainNote: "XRP Ledger", minLegUsd: 3 },
  { id: "DOGE", name: "Dogecoin", kind: "crypto", intentsAssetId: "nep141:doge.omft.near", decimals: 8, refTicker: "DOGE", chainNote: "Dogecoin", minLegUsd: 3 },
  { id: "SUI", name: "Sui", kind: "crypto", intentsAssetId: "nep141:sui.omft.near", decimals: 9, refTicker: "SUI", chainNote: "Sui", minLegUsd: 3 },
  { id: "BNB", name: "BNB", kind: "crypto", intentsAssetId: "nep245:v2_1.omni.hot.tg:56_11111111111111111111", decimals: 18, refTicker: "BNB", chainNote: "BNB Chain", minLegUsd: 3 },

  // Added 2026-12-08 from scripts/vet-tokens.ts: tokens 1Click already holds inside NEAR Intents that passed the listing
  // checks (round trip under 1% at $50 and $500, prices from 2+ exchanges with 90+ days of history, no blacklist, pause,
  // tax or freeze on the home chain, market cap over $100M). Flagged but listed: ARB, AAVE and XAUT are upgradeable
  // proxies run by their DAO or issuer; OP and VVV can mint more supply. Re-run the script before adding more.
  { id: "AVAX", name: "Avalanche", kind: "crypto", intentsAssetId: "nep141:avax.omdep.near", decimals: 18, refTicker: "AVAX", chainNote: "Avalanche", minLegUsd: 3, homeChain: "avax", coingeckoId: "avalanche-2" },
  { id: "ADA", name: "Cardano", kind: "crypto", intentsAssetId: "nep141:cardano.omft.near", decimals: 6, refTicker: "ADA", chainNote: "Cardano", minLegUsd: 3, homeChain: "cardano", coingeckoId: "cardano" },
  { id: "TRX", name: "Tron", kind: "crypto", intentsAssetId: "nep141:tron.omft.near", decimals: 6, refTicker: "TRX", chainNote: "Tron", minLegUsd: 3, homeChain: "tron", coingeckoId: "tron" },
  { id: "LTC", name: "Litecoin", kind: "crypto", intentsAssetId: "nep141:ltc.omft.near", decimals: 8, refTicker: "LTC", chainNote: "Litecoin", minLegUsd: 3, homeChain: "ltc", coingeckoId: "litecoin" },
  { id: "BCH", name: "Bitcoin Cash", kind: "crypto", intentsAssetId: "nep141:bch.omft.near", decimals: 8, refTicker: "BCH", chainNote: "Bitcoin Cash", minLegUsd: 3, homeChain: "bch", coingeckoId: "bitcoin-cash" },
  { id: "XLM", name: "Stellar", kind: "crypto", intentsAssetId: "nep245:v2_1.omni.hot.tg:1100_111bzQBB5v7AhLyPMDwS8uJgQV24KaAPXtwyVWu2KXbbfQU6NXRCz", decimals: 7, refTicker: "XLM", chainNote: "Stellar", minLegUsd: 3, homeChain: "stellar", coingeckoId: "stellar" },
  { id: "APT", name: "Aptos", kind: "crypto", intentsAssetId: "nep141:aptos.omft.near", decimals: 8, refTicker: "APT", chainNote: "Aptos", minLegUsd: 3, homeChain: "aptos", coingeckoId: "aptos" },
  { id: "DASH", name: "Dash", kind: "crypto", intentsAssetId: "nep141:dash.omft.near", decimals: 8, refTicker: "DASH", chainNote: "Dash", minLegUsd: 3, homeChain: "dash", coingeckoId: "dash" },
  { id: "POL", name: "Polygon", kind: "crypto", intentsAssetId: "nep141:pol.omdep.near", decimals: 18, refTicker: "POL", chainNote: "Polygon", minLegUsd: 3, homeChain: "pol", coingeckoId: "polygon-ecosystem-token" },
  { id: "MON", name: "Monad", kind: "crypto", intentsAssetId: "nep245:v2_1.omni.hot.tg:143_11111111111111111111", decimals: 18, refTicker: "MON", chainNote: "Monad", minLegUsd: 3, homeChain: "monad", coingeckoId: "monad" },
  { id: "XPL", name: "Plasma", kind: "crypto", intentsAssetId: "nep141:plasma.omft.near", decimals: 18, refTicker: "XPL", chainNote: "Plasma", minLegUsd: 3, homeChain: "plasma", coingeckoId: "plasma" },
  { id: "STRK", name: "Starknet", kind: "crypto", intentsAssetId: "nep141:starknet.omft.near", decimals: 18, refTicker: "STRK", chainNote: "Starknet", minLegUsd: 3, homeChain: "starknet", coingeckoId: "starknet" },
  { id: "ARB", name: "Arbitrum", kind: "crypto", intentsAssetId: "nep141:arb-0x912ce59144191c1204e64559fe8253a0e49e6548.omft.near", decimals: 18, refTicker: "ARB", chainNote: "Arbitrum", minLegUsd: 3, homeChain: "arb", coingeckoId: "arbitrum" },
  { id: "OP", name: "Optimism", kind: "crypto", intentsAssetId: "nep245:v2_1.omni.hot.tg:10_vLAiSt9KfUGKpw5cD3vsSyNYBo7", decimals: 18, refTicker: "OP", chainNote: "Optimism", minLegUsd: 3, homeChain: "op", coingeckoId: "optimism" },
  { id: "LINK", name: "Chainlink", kind: "crypto", intentsAssetId: "nep141:eth-0x514910771af9ca656af840dff83e8264ecf986ca.omft.near", decimals: 18, refTicker: "LINK", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "chainlink" },
  { id: "UNI", name: "Uniswap", kind: "crypto", intentsAssetId: "nep141:eth-0x1f9840a85d5af5bf1d1762f925bdaddc4201f984.omft.near", decimals: 18, refTicker: "UNI", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "uniswap" },
  { id: "AAVE", name: "Aave", kind: "crypto", intentsAssetId: "nep141:eth-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9.omft.near", decimals: 18, refTicker: "AAVE", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "aave" },
  { id: "ASTER", name: "Aster", kind: "crypto", intentsAssetId: "nep141:bnb-0x000ae314e2a2172a039b26378814c252734f556a.omdep.near", decimals: 18, refTicker: "ASTER", chainNote: "BNB Chain", minLegUsd: 3, homeChain: "bsc", coingeckoId: "aster-2" },
  { id: "VVV", name: "Venice", kind: "crypto", intentsAssetId: "nep141:base-0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf.omft.near", decimals: 18, refTicker: "VVV", chainNote: "Base", minLegUsd: 3, homeChain: "base", coingeckoId: "venice-token" },
  { id: "SHIB", name: "Shiba Inu", kind: "crypto", intentsAssetId: "nep141:eth-0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce.omft.near", decimals: 18, refTicker: "SHIB", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "shiba-inu" },
  { id: "PENGU", name: "Pudgy Penguins", kind: "crypto", intentsAssetId: "nep141:sol-0xaad74c68eecfc9f8c5bdcea614f6167048c795ef.omdep.near", decimals: 6, refTicker: "PENGU", chainNote: "Solana", minLegUsd: 3, homeChain: "sol", coingeckoId: "pudgy-penguins" },
  { id: "XAUT", name: "Tether Gold", kind: "crypto", intentsAssetId: "nep141:eth-0x68749665ff8d2d112fa859aa293f07a622782f38.omft.near", decimals: 6, refTicker: "XAUT", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "tether-gold" },

  // Added 2026-12-08, second pass: tokens that trade, but thinly, or that no exchange lists. Same contract checks as
  // above; what changed is that cost and depth no longer keep a token off. Buyers see every leg's cost and what selling
  // straight back would return, every buy is quoted back to USDC before it runs, and maxLegUsd caps one buy's leg at the
  // largest size that round-tripped at ≤ 5% (scripts/vet-tokens.ts). Round trips measured: 0.8–1.9%.
  // Priced from a DEX pool (no 2 exchanges): AURORA, RHEA, BOME. Market cap under $50M: all but WIF, SPX and TRUMP (INX $6M).
  // Flags: KNC, COW upgradeable proxies; SPX (Solana) mint authority. RHEA (NEAR) checked by hand: standard NEP-141
  // plus update_metadata, no mint/pause/upgrade method, no access keys (code 3XbB1xkQ…). Left out: ADI (its symbol is
  // Analog Devices' ticker), and the NEAR memes whose pools trade under $5k a day (BLACKDRAGON, SHITZU, JAMBO, …).
  { id: "AURORA", name: "Aurora", kind: "crypto", intentsAssetId: "nep141:eth-0xaaaaaa20d9e0e2461697782ef11675f668207961.omft.near", decimals: 18, refTicker: "AURORA", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "aurora-near", pool: { network: "eth", address: "0x629D22E6eEaC46A11dBC96be93b90aee9309Be4c" } },
  { id: "RHEA", name: "Rhea", kind: "crypto", intentsAssetId: "nep141:token.rhealab.near", decimals: 18, refTicker: "RHEA", chainNote: "NEAR", minLegUsd: 3, homeChain: "near", coingeckoId: "rhea-2", pool: { network: "near", address: "refv1-6458" } },
  { id: "KNC", name: "Kyber Network", kind: "crypto", intentsAssetId: "nep141:eth-0xdefa4e8a7bcba345f687a2f1456f5edd9ce97202.omft.near", decimals: 18, refTicker: "KNC", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "kyber-network-crystal" },
  { id: "TURBO", name: "Turbo", kind: "crypto", intentsAssetId: "nep141:eth-0xa35923162c49cf95e6bf26623385eb431ad920d3.omft.near", decimals: 18, refTicker: "TURBO", chainNote: "Ethereum", minLegUsd: 3, maxLegUsd: 250, homeChain: "eth", coingeckoId: "turbo" },
  { id: "WIF", name: "dogwifhat", kind: "crypto", intentsAssetId: "nep141:sol-b9c68f94ec8fd160137af8cdfe5e61cd68e2afba.omft.near", decimals: 6, refTicker: "WIF", chainNote: "Solana", minLegUsd: 3, maxLegUsd: 50, homeChain: "sol", coingeckoId: "dogwifcoin" },
  { id: "BOME", name: "BOOK OF MEME", kind: "crypto", intentsAssetId: "nep141:sol-57d087fd8c460f612f8701f5499ad8b2eec5ab68.omft.near", decimals: 6, refTicker: "BOME", chainNote: "Solana", minLegUsd: 3, homeChain: "sol", coingeckoId: "book-of-meme", pool: { network: "solana", address: "DSUvc5qf5LJHHV5e2tD184ixotSnCnwj7i4jJa4Xsrmt" } },
  { id: "COW", name: "CoW Protocol", kind: "crypto", intentsAssetId: "nep141:gnosis-0x177127622c4a00f3d409b75571e12cb3c8973d3c.omft.near", decimals: 18, refTicker: "COW", chainNote: "Gnosis", minLegUsd: 3, maxLegUsd: 100, homeChain: "gnosis", coingeckoId: "cow-protocol" },
  { id: "BERA", name: "Berachain", kind: "crypto", intentsAssetId: "nep141:bera.omft.near", decimals: 18, refTicker: "BERA", chainNote: "Berachain", minLegUsd: 3, maxLegUsd: 100, homeChain: "bera", coingeckoId: "berachain-bera" },
  { id: "KAITO", name: "Kaito", kind: "crypto", intentsAssetId: "nep141:base-0x98d0baa52b2d063e780de12f615f963fe8537553.omft.near", decimals: 18, refTicker: "KAITO", chainNote: "Base", minLegUsd: 3, maxLegUsd: 250, homeChain: "base", coingeckoId: "kaito" },
  { id: "INX", name: "Infinex", kind: "crypto", intentsAssetId: "nep141:eth-0xdef1b2d939edc0e4d35806c59b3166f790175afe.omft.near", decimals: 18, refTicker: "INX", chainNote: "Ethereum", minLegUsd: 3, homeChain: "eth", coingeckoId: "infinex-2" },
  { id: "ALEO", name: "Aleo", kind: "crypto", intentsAssetId: "nep141:aleo.omft.near", decimals: 6, refTicker: "ALEO", chainNote: "Aleo", minLegUsd: 3, homeChain: "aleo", coingeckoId: "aleo" },
  { id: "SPX", name: "SPX6900", kind: "crypto", intentsAssetId: "nep141:sol-c634d063ceff771aff0c972ec396fd915a6bbd0e.omft.near", decimals: 8, refTicker: "SPX", chainNote: "Solana", minLegUsd: 3, maxLegUsd: 100, homeChain: "sol", coingeckoId: "spx6900" },
  { id: "TRUMP", name: "Official Trump", kind: "crypto", intentsAssetId: "nep141:sol-c58e6539c2f2e097c251f8edf11f9c03e581f8d4.omft.near", decimals: 6, refTicker: "TRUMP", chainNote: "Solana", minLegUsd: 3, maxLegUsd: 250, homeChain: "sol", coingeckoId: "official-trump" },

  // Meme coins on Rhea (research 2026-11-10/11). Neither is on 1Click; both have locked Rhea DCL pools against wNEAR
  // with ~$100k+ liquidity. Swaps cost ~1–1.5% each way at $10–$250 (the pool fee is 1%). minLegUsd is our own floor:
  // DCL quotes any size, but below ~$5 the gas and rounding aren't worth it.
  {
    id: "HOOT",
    name: "Hoot",
    kind: "meme",
    venue: "rhea",
    intentsAssetId: "nep141:hoot-8ecf65.launchpad.justhoot.near",
    decimals: 18,
    refTicker: "HOOT",
    chainNote: "NEAR (Rhea)",
    minLegUsd: 5,
    rhea: {
      token: "hoot-8ecf65.launchpad.justhoot.near",
      pool: "hoot-8ecf65.launchpad.justhoot.near|wrap.near|10000",
      geckoPool: "refv2-hoot-8ecf65.launchpad.justhoot.near:wrap.near:10000",
      // Upgradable launchpad token with set_transfer_fee (0 today). Checked 2026-11-11 via view_account.
      pinnedCodeHash: "2uPhSwUzMbV9MHHitiWUKTdPeRGYXHJungpoH5kDbL2d",
      transferFeeView: true,
    },
  },
  {
    id: "NEARLY",
    name: "NEARLY",
    kind: "meme",
    venue: "rhea",
    intentsAssetId: "nep141:nearly-993927.nearlytrade.near",
    decimals: 18,
    refTicker: "NEARLY",
    chainNote: "NEAR (Rhea)",
    minLegUsd: 5,
    rhea: {
      token: "nearly-993927.nearlytrade.near",
      pool: "nearly-993927.nearlytrade.near|wrap.near|10000",
      geckoPool: "refv2-nearly-993927.nearlytrade.near:wrap.near:10000",
      // Immutable global contract: no upgrade, owner or fee methods.
    },
  },
  // Added 2026-11-11: IMEME, the other NEAR meme coin above $50k market cap with $20k+ pool liquidity and no tax.
  // Tax tokens (nearly.trade launches with a buy/sell tax, e.g. BATMAN) are left out on purpose: selling one from
  // NEAR Intents makes intents.near credit the tax back as a "refund" it never received (tested 2026-11-10, tx
  // 4PTzcrJRF7FCNBMzaYF1VuAYSUNTWawRJW1Hs6EBMkDD). A global contract pinned by hash with no access keys.
  {
    id: "IMEME",
    name: "IMEME",
    kind: "meme",
    venue: "rhea",
    intentsAssetId: "nep141:imeme-2.v2-launchpad.justhoot.near",
    decimals: 18,
    refTicker: "IMEME",
    chainNote: "NEAR (Rhea)",
    minLegUsd: 5,
    rhea: {
      token: "imeme-2.v2-launchpad.justhoot.near",
      pool: "imeme-2.v2-launchpad.justhoot.near|wrap.near|10000",
      geckoPool: "refv2-imeme-2.v2-launchpad.justhoot.near:wrap.near:10000",
      transferFeeView: true, // justhoot v2: the fee is locked at launch (0), still checked
    },
  },

  { id: "USDC", name: "USD Coin", kind: "stable", intentsAssetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", decimals: 6, refTicker: "USDC", chainNote: "NEAR", minLegUsd: 0 },
];

export const USDC = ASSETS.find((a) => a.id === "USDC")!;
export const BENCHMARKS = ["SPY", "BTC"] as const;

const byId = new Map(ASSETS.map((a) => [a.id, a]));
export function getAsset(id: string): Asset {
  const a = byId.get(id);
  if (!a) throw new Error(`Unknown asset: ${id}`);
  return a;
}
export const isMarketAsset = (a: Asset) => a.kind === "stock" || a.kind === "etf";
export const isRhea = (a: Asset) => a.venue === "rhea";
export const isMeme = (id: string) => byId.get(id)?.kind === "meme";
export const isListed = (id: string) => byId.has(id);

const byIntents = new Map(ASSETS.map((a) => [a.intentsAssetId, a]));
export const assetByIntentsId = (intentsAssetId: string): Asset | undefined => byIntents.get(intentsAssetId);

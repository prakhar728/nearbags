// Which 1Click tokens are safe to list? (docs/plans/external-legs.md, step 1: "Intents assets")
//
// For every token that 1Click holds inside NEAR Intents and nearbags doesn't list yet, this runs the listing checks and
// prints PASS / FLAG / FAIL with the reasons. Read-only: dry quotes and public APIs, no keys, no money.
//
//   pnpm tsx scripts/vet-tokens.ts                 all candidates
//   pnpm tsx scripts/vet-tokens.ts LINK AAVE       only these symbols
//   pnpm tsx scripts/vet-tokens.ts --json out.json also write every measurement
//
// Checks (a FAIL on any one keeps the token off the list):
//   1. Tradable both ways on 1Click: a buy and a sell-back quote at $50 and at $500 (the largest leg: $1,000 × 50%),
//      round trip ≤ 3% at both sizes (FLAG above 1.5%). Smallest leg that quotes becomes minLegUsd.
//   2. Live prices from at least 2 of Binance, Coinbase and Kraken (the guard needs a median), agreeing within 2%, and
//      within 2% of 1Click's own price (catches a ticker that means a different coin on an exchange).
//   3. At least 90 days of daily closes from 2 of those exchanges (backtests).
//   4. Contract on its home chain (GoPlus): EVM: source verified; no honeypot, tax, blacklist, pause, balance changes by
//      the owner, hidden owner, self-destruct or adjustable slippage. Solana: no freeze authority, transfer fee, transfer
//      hook, permanent delegate or non-transferable flag. Upgradeable proxies and mintable supply are FLAGs, not FAILs.
//      Why it matters for a token held inside Intents: the bridge holds the real token on its home chain, so a freeze,
//      pause or blacklist there can stop withdrawals and dry up solver quotes.
//   5. Market cap at least $50M (CoinGecko; FLAG under $150M).
import { binance, coinbase, kraken, type Bar } from "../src/lib/prices/sources";
import { ASSETS, USDC } from "../src/lib/assets";
import { writeFileSync } from "node:fs";

const UA = { "User-Agent": "nearbags-listing-check/1.0", Accept: "application/json" };
const ACCT = "0".repeat(63) + "1"; // any implicit account: dry quotes move nothing
const SIZES = [50, 500];
const MIN_LEG_TRIES = [3, 12, 32];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface OneClickToken { assetId: string; decimals: number; blockchain: string; symbol: string; price: number; coingeckoId?: string; contractAddress?: string }
type Verdict = "PASS" | "FLAG" | "FAIL";
interface Result {
  symbol: string; chain: string; assetId: string; coingeckoId: string; decimals: number;
  roundTrip: Record<number, number | null>; minLegUsd: number | null; maxRoundTripUsd: number | null;
  live: Record<string, number>; historyDays: Record<string, number>; marketCap?: number; volume24h?: number;
  contract: { fails: string[]; flags: string[]; checked: string };
  fails: string[]; flags: string[]; verdict: Verdict;
}

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { ...init, headers: { ...UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(20_000) });
    if (r.ok) return (await r.json()) as T;
    if (r.status !== 429 && r.status < 500) throw new Error(`${r.status} ${url.split("?")[0]}`);
    await sleep(2000 * (i + 1));
  }
  throw new Error(`gave up on ${url.split("?")[0]}`);
}

// ---------- 1. Candidates ----------

const STABLE_OR_WRAPPED = new Set([
  "usd-coin", "tether", "dai", "usdt0", "usd1-wlfi", "frax", "falcon-finance", "global-dollar", "ethena-usde", "usdcx", "usdcx-movement",
  "monerium-eur-money-2", "monerium-gbp-emoney", "xdai", "wrapped-bitcoin", "coinbase-wrapped-btc", "hemi-bitcoin", "strkbtc",
  "wrapped-steth", "staked-near", "wrapped-near",
]);
const LISTED_CG = new Set(["bitcoin", "ethereum", "solana", "near", "zcash", "ripple", "dogecoin", "sui", "binancecoin"]);

function candidates(tokens: OneClickToken[], only: string[]): OneClickToken[] {
  const listed = new Set(ASSETS.map((a) => a.intentsAssetId));
  return tokens.filter((t) => {
    const cg = t.coingeckoId ?? "";
    const inIntents = t.assetId.startsWith("nep141:") || t.assetId.startsWith("nep245:"); // 1cs_v1 ids are not held in Intents
    if (only.length) return inIntents && only.includes(sym(t));
    return (
      inIntents &&
      !t.symbol.includes("DEPRECATED") &&
      !listed.has(t.assetId) &&
      cg && !cg.startsWith("custom:") && !STABLE_OR_WRAPPED.has(cg) && !LISTED_CG.has(cg) &&
      t.price > 0
    );
  });
}
const sym = (t: OneClickToken) => t.symbol.replace(/^\$/, "").replace(/_?\(DEPRECATED\)$/, "").toUpperCase();
// Exchange tickers that differ from 1Click's symbol.
const EXCHANGE_SYMBOL: Record<string, string> = { GRAM: "TON" };

// ---------- 2. 1Click quotes ----------

async function quote(from: string, to: string, amount: bigint): Promise<bigint | null> {
  const body = {
    dry: true, swapType: "EXACT_INPUT", slippageTolerance: 100, originAsset: from, depositType: "INTENTS", destinationAsset: to,
    amount: amount.toString(), recipient: ACCT, recipientType: "INTENTS", refundTo: ACCT, refundType: "INTENTS",
    deadline: new Date(Date.now() + 600_000).toISOString(),
  };
  for (let i = 0; i < 3; i++) {
    const r = await fetch("https://1click.chaindefuser.com/v0/quote", {
      method: "POST", headers: { ...UA, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (r && (r.status === 200 || r.status === 201)) {
      const q = (await r.json()) as { quote?: { amountOut?: string } };
      return q.quote?.amountOut ? BigInt(q.quote.amountOut) : null;
    }
    if (r && r.status !== 429 && r.status < 500) {
      if (process.env.DEBUG) console.error(`quote ${to.slice(0, 40)} ${r.status} ${(await r.text()).slice(0, 160)}`);
      return null; // "no liquidity" and friends
    }
    await sleep(1500 * (i + 1));
  }
  return null;
}

async function roundTrip(t: OneClickToken, usd: number): Promise<number | null> {
  const inAmt = BigInt(Math.round(usd * 1e6));
  const got = await quote(USDC.intentsAssetId, t.assetId, inAmt);
  if (!got || got === 0n) return null;
  const back = await quote(t.assetId, USDC.intentsAssetId, got);
  if (!back) return null;
  return 1 - Number(back) / Number(inAmt);
}

async function minLeg(t: OneClickToken): Promise<number | null> {
  for (const usd of MIN_LEG_TRIES) if (await quote(USDC.intentsAssetId, t.assetId, BigInt(usd * 1e6))) return usd;
  return null;
}

// ---------- 3. Exchange prices ----------

async function livePrices(s: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  await Promise.allSettled([
    json<{ price: string }>(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${s}USDT`).then((r) => (out.binance = Number(r.price))),
    json<{ price: string }>(`https://api.exchange.coinbase.com/products/${s}-USD/ticker`).then((r) => (out.coinbase = Number(r.price))),
    json<{ result: Record<string, { c: [string] }> }>(`https://api.kraken.com/0/public/Ticker?pair=${s}USD`).then((r) => {
      const v = Object.values(r.result ?? {})[0];
      if (v) out.kraken = Number(v.c[0]);
    }),
  ]);
  for (const k of Object.keys(out)) if (!(out[k] > 0)) delete out[k];
  return out;
}

async function historyDays(s: string): Promise<Record<string, number>> {
  const from = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
  const out: Record<string, number> = {};
  const fetchers: [string, (s: string, f: string) => Promise<Bar[]>][] = [["binance", binance], ["coinbase", coinbase], ["kraken", kraken]];
  await Promise.allSettled(fetchers.map(([n, f]) => f(s, from).then((b) => (out[n] = b.length))));
  return out;
}

// ---------- 4. Contract checks (GoPlus) ----------

const EVM_CHAIN_ID: Record<string, number> = { eth: 1, base: 8453, arb: 42161, bsc: 56, gnosis: 100, pol: 137, avax: 43114, op: 10 };
type GoPlus = Record<string, unknown>;

function homeAddress(t: OneClickToken): string | null {
  // nep141:base-0xabc….omft.near, nep141:bnb-0xabc….omdep.near, nep141:sol-<hex>.omft.near (Solana mints come from contractAddress)
  if (t.contractAddress && !t.contractAddress.includes(".near")) return t.contractAddress;
  const m = /^nep141:[a-z]+-(0x[0-9a-f]{40})\./.exec(t.assetId);
  return m ? m[1] : null;
}
const chainOf = (t: OneClickToken) => (t.blockchain === "bsc" ? "bsc" : t.blockchain);

async function goplusEvm(chainId: number, addr: string): Promise<GoPlus | null> {
  // One address per call: the free tier answers only the first of a batch.
  const r = await json<{ result?: Record<string, GoPlus> }>(`https://api.gopluslabs.io/api/v1/token_security/${chainId}?contract_addresses=${addr}`);
  await sleep(2500); // free tier: ~30 calls a minute
  return Object.entries(r.result ?? {}).find(([k]) => k.toLowerCase() === addr.toLowerCase())?.[1] ?? null;
}
async function goplusSolana(mint: string): Promise<GoPlus | null> {
  const r = await json<{ result?: Record<string, GoPlus> }>(`https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${mint}`);
  await sleep(2500);
  return r.result?.[mint] ?? null;
}

function judgeEvm(g: GoPlus | null): Result["contract"] {
  if (!g) return { fails: ["no contract report"], flags: [], checked: "goplus" };
  const on = (k: string) => g[k] === "1";
  const fails: string[] = [];
  const flags: string[] = [];
  if (g.is_open_source === "0") fails.push("source not verified");
  if (on("is_honeypot")) fails.push("honeypot");
  for (const k of ["buy_tax", "sell_tax", "transfer_tax"]) if (Number(g[k] ?? 0) > 0) fails.push(`${k.replace("_", " ")} ${Number(g[k]) * 100}%`);
  if (on("cannot_sell_all")) fails.push("can't sell all");
  if (on("is_blacklisted")) fails.push("blacklist");
  if (on("transfer_pausable")) fails.push("transfers pausable");
  if (on("owner_change_balance")) fails.push("owner can change balances");
  if (on("hidden_owner")) fails.push("hidden owner");
  if (on("selfdestruct")) fails.push("self-destruct");
  if (on("slippage_modifiable") || on("personal_slippage_modifiable")) fails.push("tax adjustable");
  if (on("can_take_back_ownership")) fails.push("ownership can be reclaimed");
  if (on("trading_cooldown")) fails.push("trading cooldown");
  if (on("is_proxy")) flags.push("upgradeable proxy");
  if (on("is_mintable")) flags.push("mintable");
  return { fails, flags, checked: "goplus" };
}

function judgeSolana(g: GoPlus | null): Result["contract"] {
  if (!g) return { fails: ["no contract report"], flags: [], checked: "goplus" };
  const st = (k: string) => (g[k] as { status?: string } | undefined)?.status === "1";
  const list = (k: string) => Array.isArray(g[k]) && (g[k] as unknown[]).length > 0;
  const fails: string[] = [];
  const flags: string[] = [];
  if (st("freezable")) fails.push("freeze authority");
  if (st("balance_mutable_authority")) fails.push("permanent delegate");
  if (list("transfer_hook")) fails.push("transfer hook");
  if (g.transfer_fee && Object.keys(g.transfer_fee as object).length) fails.push("transfer fee");
  if (g.non_transferable === "1") fails.push("non-transferable");
  if (st("closable")) flags.push("mint can be closed");
  if (st("mintable")) flags.push("mintable");
  return { fails, flags, checked: "goplus" };
}

// ---------- Run ----------

async function main() {
  const args = process.argv.slice(2);
  const jsonAt = args.indexOf("--json");
  const jsonPath = jsonAt >= 0 ? args[jsonAt + 1] : null;
  const only = args.filter((a, i) => !a.startsWith("--") && (jsonAt < 0 || i !== jsonAt + 1)).map((s) => s.toUpperCase());

  const tokens = await json<OneClickToken[]>("https://1click.chaindefuser.com/v0/tokens");
  const list = candidates(tokens, only);
  console.error(`${tokens.length} 1Click tokens, ${list.length} candidates`);

  const cgIds = [...new Set(list.map((t) => t.coingeckoId!))];
  const markets = new Map<string, { market_cap: number; total_volume: number }>();
  for (let i = 0; i < cgIds.length; i += 100) {
    const rows = await json<{ id: string; market_cap: number; total_volume: number }[]>(
      `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&per_page=250&ids=${cgIds.slice(i, i + 100).join(",")}`,
    ).catch(() => []);
    for (const r of rows) markets.set(r.id, r);
  }

  const results: Result[] = [];
  for (const t of list) {
    const s = EXCHANGE_SYMBOL[sym(t)] ?? sym(t);
    // Quotes one at a time: 1Click refuses bursts.
    const [live, hist] = await Promise.all([livePrices(s), historyDays(s)]);
    const rt50 = await roundTrip(t, SIZES[0]);
    const rt500 = await roundTrip(t, SIZES[1]);
    const leg = await minLeg(t);
    // When $500 fails, find the largest size that still round-trips, to see how far off it is.
    let maxRt: number | null = rt500 != null ? 500 : null;
    if (rt500 == null && rt50 != null) {
      for (const usd of [250, 100]) {
        if ((await roundTrip(t, usd)) != null) {
          maxRt = usd;
          break;
        }
      }
    }

    let contract: Result["contract"];
    const addr = homeAddress(t);
    if (chainOf(t) === "sol" && addr) contract = judgeSolana(await goplusSolana(addr).catch(() => null));
    else if (EVM_CHAIN_ID[chainOf(t)] && addr) contract = judgeEvm(await goplusEvm(EVM_CHAIN_ID[chainOf(t)], addr).catch(() => null));
    else if (!addr && /^nep(141|245):[a-z]+\.(omft|omdep)\.near$|^nep245:v2_1\.omni\.hot\.tg:\d+_1{20}$/.test(t.assetId)) contract = { fails: [], flags: [], checked: "native coin" };
    else contract = { fails: [], flags: ["contract not checked (NEAR or other chain): review by hand"], checked: "manual" };

    const fails = [...contract.fails];
    const flags = [...contract.flags];
    for (const [usd, rt] of [[50, rt50], [500, rt500]] as const) {
      if (rt == null) fails.push(usd === 500 && maxRt ? `round trips only up to $${maxRt}` : `no round trip at $${usd}`);
      else if (rt > 0.03) fails.push(`round trip ${(rt * 100).toFixed(1)}% at $${usd}`);
      else if (rt > 0.015) flags.push(`round trip ${(rt * 100).toFixed(1)}% at $${usd}`);
    }
    const lv = Object.values(live);
    if (lv.length < 2) fails.push(`live price from ${lv.length} exchange${lv.length === 1 ? "" : "s"}`);
    else {
      const sorted = [...lv].sort((a, b) => a - b);
      const med = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
      if (Math.max(...lv) / Math.min(...lv) - 1 > 0.02) fails.push("exchanges disagree > 2%");
      if (Math.abs(med / t.price - 1) > 0.02) fails.push(`exchange price ${med.toPrecision(4)} vs 1Click ${t.price.toPrecision(4)}`);
    }
    const longHist = Object.values(hist).filter((d) => d >= 90).length;
    if (longHist < 2) fails.push(`90+ days of history from ${longHist} exchange${longHist === 1 ? "" : "s"}`);
    const m = markets.get(t.coingeckoId!);
    if (!m) flags.push("no CoinGecko market data");
    else if (m.market_cap < 50e6) fails.push(`market cap $${(m.market_cap / 1e6).toFixed(0)}M`);
    else if (m.market_cap < 150e6) flags.push(`market cap $${(m.market_cap / 1e6).toFixed(0)}M`);

    const r: Result = {
      symbol: sym(t), chain: t.blockchain, assetId: t.assetId, coingeckoId: t.coingeckoId!, decimals: t.decimals,
      roundTrip: { 50: rt50, 500: rt500 }, minLegUsd: leg, maxRoundTripUsd: maxRt, live, historyDays: hist, marketCap: m?.market_cap, volume24h: m?.total_volume,
      contract, fails, flags, verdict: fails.length ? "FAIL" : flags.length ? "FLAG" : "PASS",
    };
    results.push(r);
    const pct = (x: number | null) => (x == null ? "  —  " : `${(x * 100).toFixed(2)}%`.padStart(6));
    console.log(
      `${r.verdict.padEnd(4)} ${r.symbol.padEnd(9)} ${r.chain.padEnd(6)} rt $50 ${pct(rt50)} $500 ${pct(rt500)}  min $${leg ?? "—"}`.padEnd(60) +
        ` ${[...fails, ...flags.map((f) => `(${f})`)].join("; ")}`,
    );
  }

  if (jsonPath) writeFileSync(jsonPath, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  const n = (v: Verdict) => results.filter((r) => r.verdict === v).length;
  console.error(`\n${n("PASS")} pass, ${n("FLAG")} flag, ${n("FAIL")} fail`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

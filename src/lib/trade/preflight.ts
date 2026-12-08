// Preflight (spec §5.4 step 1, Q11): before any money moves, quote every leg and run the price guard.
// Any leg that can't quote or is blocked → the whole buy is blocked. Each leg is also quoted back to USDC: a token that
// could be bought but not sold right now would leave the bag stuck (sells are all-or-nothing), so that blocks the buy
// too, and the buyer sees what selling straight away would return.
import "server-only";
import { getAsset, USDC } from "@/lib/assets";
import { oneclick, OneClickError } from "@/lib/oneclick";
import { livePrice } from "@/lib/prices/live";
import { disagreementProblem, quoteLeg, RheaNoLiquidity, tokenSafety } from "@/lib/rhea";
import { guard, usSession, type GuardResult } from "./guard";

export const SLIPPAGE_BPS = 100; // Q11: 1% max per leg
const QUOTE_CONCURRENCY = 4;
// Any well-formed implicit account works as the recipient of a dry quote.
const DRY_ACCOUNT = "0".repeat(63) + "1";

import type { WeightInput } from "./types";
export type { WeightInput };

export interface LegPlan {
  assetId: string;
  weightBps: number;
  usdcIn: string; // smallest units (6 decimals)
}

export interface LegCheck extends LegPlan {
  ok: boolean;
  reason?: string; // human-readable why it can't trade
  amountOut?: string;
  amountOutFormatted?: string;
  amountOutUsd?: number;
  guard?: GuardResult;
  priceDisagreement?: number; // stocks: indicative vs underlying × multiplier
  venue?: "oneclick" | "rhea";
  sellBackUsd?: number; // USDC a dry quote returns for selling amountOut straight back (the round trip)
}

export interface FeeSplit {
  grossUsdc: bigint;
  creatorFee: bigint;
  platformFee: bigint;
  netUsdc: bigint;
}

/** Fees are taken from the USDC that landed in the basket account, before legs (spec Q10). Rounded down. */
export function splitFees(grossUsdc: bigint, creatorFeeBps: number, platformFeeBps: number): FeeSplit {
  const creatorFee = (grossUsdc * BigInt(creatorFeeBps)) / 10_000n;
  const platformFee = (grossUsdc * BigInt(platformFeeBps)) / 10_000n;
  return { grossUsdc, creatorFee, platformFee, netUsdc: grossUsdc - creatorFee - platformFee };
}

/** Split net USDC across weights; the last leg takes the rounding remainder so nothing is left behind. */
export function planLegs(netUsdc: bigint, weights: WeightInput[]): LegPlan[] {
  let used = 0n;
  return weights.map((w, i) => {
    const amt = i === weights.length - 1 ? netUsdc - used : (netUsdc * BigInt(w.weightBps)) / 10_000n;
    used += amt;
    return { assetId: w.assetId, weightBps: w.weightBps, usdcIn: amt.toString() };
  });
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function checkBuyLegs(legs: LegPlan[], account = DRY_ACCOUNT): Promise<LegCheck[]> {
  const session = usSession();
  return mapLimit(legs, QUOTE_CONCURRENCY, async (leg): Promise<LegCheck> => {
    const asset = getAsset(leg.assetId);
    if (asset.id === "USDC") {
      return { ...leg, ok: true, amountOut: leg.usdcIn, amountOutUsd: Number(leg.usdcIn) / 1e6 };
    }
    if (asset.venue === "rhea") return checkRheaBuyLeg(leg, session);
    try {
      const [q, ref] = await Promise.all([
        oneclick.quote({
          dry: true,
          slippageTolerance: SLIPPAGE_BPS,
          originAsset: USDC.intentsAssetId,
          depositType: "INTENTS",
          destinationAsset: asset.intentsAssetId,
          amount: leg.usdcIn,
          recipient: account,
          recipientType: "INTENTS",
          refundTo: account,
          refundType: "INTENTS",
        }),
        livePrice(asset.id),
      ]);
      const usd = Number(leg.usdcIn) / 1e6;
      const units = Number(q.quote.amountOut) / 10 ** asset.decimals;
      const g = guard({ side: "buy", usd, units, referencePrice: ref.price, kind: asset.kind, session });
      const back = g.verdict === "block" ? null : await sellBack(asset.intentsAssetId, q.quote.amountOut, account);
      const reason =
        g.verdict === "block"
          ? `${asset.id} is quoting ${(g.deviation * 100).toFixed(1)}% above the market price right now.`
          : back == null
            ? cantSellBack(asset.id, asset.maxLegUsd)
            : undefined;
      return {
        ...leg,
        ok: g.verdict !== "block" && back != null,
        reason,
        sellBackUsd: back ?? undefined,
        amountOut: q.quote.amountOut,
        amountOutFormatted: q.quote.amountOutFormatted,
        amountOutUsd: Number(q.quote.amountOutUsd),
        guard: g,
        priceDisagreement: ref.disagreement,
      };
    } catch (e) {
      const msg =
        e instanceof OneClickError && e.noLiquidity
          ? `${asset.id} isn't tradable right now (no liquidity).`
          : `${asset.id} couldn't be quoted: ${(e as Error).message.slice(0, 160)}`;
      return { ...leg, ok: false, reason: msg };
    }
  });
}

const cantSellBack = (id: string, cap?: number) =>
  `${id} can be bought but not sold back at this size right now, so the bag could get stuck. ${cap ? `It takes up to $${cap} a buy; try` : "Try"} a smaller amount.`;

/** USDC (in dollars) a dry quote gives for selling `amount` of a 1Click asset back. null = no route right now. */
async function sellBack(assetId: string, amount: string, account: string): Promise<number | null> {
  try {
    const q = await oneclick.quote({
      dry: true,
      slippageTolerance: SLIPPAGE_BPS,
      originAsset: assetId,
      depositType: "INTENTS",
      destinationAsset: USDC.intentsAssetId,
      amount,
      recipient: account,
      recipientType: "INTENTS",
      refundTo: account,
      refundType: "INTENTS",
    });
    return Number(q.quote.amountOut) / 1e6;
  } catch (e) {
    if (e instanceof OneClickError && e.noLiquidity) return null;
    throw e;
  }
}

/** A meme-coin leg: quote USDC → meme on Rhea's DCL contract (exact, on-chain) and guard it against the pool mid. */
async function checkRheaBuyLeg(leg: LegPlan, session: ReturnType<typeof usSession>): Promise<LegCheck> {
  const asset = getAsset(leg.assetId);
  try {
    const safety = await tokenSafety(asset.id);
    if (!safety.ok) return { ...leg, venue: "rhea", ok: false, reason: `Buying ${asset.id} is paused: ${safety.reason}` };
    const [q, ref] = await Promise.all([quoteLeg("USDC", asset.id, leg.usdcIn), livePrice(asset.id)]);
    const jumped = disagreementProblem(asset.id, ref.disagreement);
    if (jumped) return { ...leg, venue: "rhea", ok: false, reason: jumped, priceDisagreement: ref.disagreement };
    const usd = Number(leg.usdcIn) / 1e6;
    const units = Number(q.amountOut) / 10 ** asset.decimals;
    const g = guard({ side: "buy", usd, units, referencePrice: ref.price, kind: asset.kind, session });
    let back: number | null = null;
    if (g.verdict !== "block") {
      try {
        back = Number((await quoteLeg(asset.id, "USDC", q.amountOut)).amountOut) / 1e6;
      } catch (e) {
        if (!(e instanceof RheaNoLiquidity)) throw e;
      }
    }
    return {
      ...leg,
      venue: "rhea",
      ok: g.verdict !== "block" && back != null,
      reason:
        g.verdict === "block"
          ? `${asset.id} is quoting ${(g.deviation * 100).toFixed(1)}% above its pool price right now (thin liquidity).`
          : back == null
            ? cantSellBack(asset.id, asset.maxLegUsd)
            : undefined,
      sellBackUsd: back ?? undefined,
      amountOut: q.amountOut,
      amountOutFormatted: units.toLocaleString("en-US", { maximumFractionDigits: 2 }),
      amountOutUsd: units * ref.price,
      guard: g,
      priceDisagreement: ref.disagreement,
    };
  } catch (e) {
    const msg = e instanceof RheaNoLiquidity ? e.message : `${asset.id} couldn't be quoted on Rhea: ${(e as Error).message.slice(0, 160)}`;
    return { ...leg, venue: "rhea", ok: false, reason: msg };
  }
}

export interface BuyPreflight {
  ok: boolean;
  session: ReturnType<typeof usSession>;
  fees: { grossUsdc: string; creatorFee: string; platformFee: string; netUsdc: string };
  legs: LegCheck[];
  blockedBy: string[];
  warnings: string[];
  estValueUsd: number; // what the buyer ends up holding, per the quotes
  sellBackUsd: number | null; // what selling it all straight back would return now (null when a leg is blocked)
}

export async function preflightBuy(params: {
  weights: WeightInput[];
  grossUsdc: bigint; // USDC expected in the basket account after funding
  creatorFeeBps: number;
  platformFeeBps: number;
  account?: string;
}): Promise<BuyPreflight> {
  const fees = splitFees(params.grossUsdc, params.creatorFeeBps, params.platformFeeBps);
  const legs = await checkBuyLegs(planLegs(fees.netUsdc, params.weights), params.account);
  const blockedBy = legs.filter((l) => !l.ok).map((l) => l.reason ?? `${l.assetId} unavailable`);
  const warnings = legs
    .filter((l) => l.ok && l.guard?.verdict === "warn")
    .map((l) => `${l.assetId} is ${(l.guard!.deviation * 100).toFixed(1)}% above the ${l.venue === "rhea" ? "pool" : "market"} price.`);
  return {
    ok: blockedBy.length === 0,
    session: usSession(),
    fees: {
      grossUsdc: fees.grossUsdc.toString(),
      creatorFee: fees.creatorFee.toString(),
      platformFee: fees.platformFee.toString(),
      netUsdc: fees.netUsdc.toString(),
    },
    legs,
    blockedBy,
    warnings,
    estValueUsd: legs.reduce((s, l) => s + (l.amountOutUsd ?? 0), 0),
    sellBackUsd: blockedBy.length ? null : legs.reduce((s, l) => s + (l.assetId === "USDC" ? Number(l.usdcIn) / 1e6 : (l.sellBackUsd ?? 0)), 0),
  };
}

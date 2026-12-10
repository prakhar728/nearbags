"use client";
// Buy panel for a basket page (spec §5.4). The basket page only mounts it:
//   <BuyPanel basket={{ id, slug, name, feeBps, minBuyUsd, status, assets }} />
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConfig } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/Skeleton";
import { ASSETS, getAsset } from "@/lib/assets";
import { useAuth } from "@/lib/client/auth";
import { driveOrder, getOrder, retryLeg } from "@/lib/client/order-runner";
import { canPayFromEvm, canPayFromNear, payFromEvm, payFromNear, type PayToken } from "@/lib/client/pay";
import { useWalletBalances } from "@/lib/client/balances";
import { CHAIN_NAMES, TokenPicker } from "./TokenPicker";
import type { BasketKey } from "@/lib/intents/keys";
import { randomBasketKey } from "@/lib/intents/keys";
import { signIntents } from "@/lib/intents/payload";
import { ownershipProof } from "@/lib/intents/proof";
import { giftKey, saveGiftKey } from "@/lib/client/keystore";
import { giftLink } from "@/lib/client/gift";
import { GIFT } from "@/lib/gift-rules";
import type { BuyPreflight } from "@/lib/trade/preflight";
import type { OrderView } from "@/lib/trade/orders";
import type { WeightInput } from "@/lib/trade/types";
import { AssetTag } from "@/components/AssetLogo";
import { MemeNotice } from "@/components/basket/MemeNotice";
import { tokenAmount } from "@/lib/format";

export interface BuyPanelBasket {
  id: number;
  slug: string;
  name: string;
  feeBps: number;
  minBuyUsd: number;
  maxBuyUsd?: number; // lower than $1,000 when a thin token caps how much one buy can put in it
  status: "draft" | "pending" | "live" | "closed" | "hidden";
  assets: WeightInput[];
  agentManaged?: boolean;
}

type Phase = "form" | "review" | "working" | "order";

const EVM = new Set(["eth", "arb", "base", "op", "pol", "bsc"]);
const usd = (x: number) => `$${x.toFixed(2)}`;
const pctOf = (part: number, whole: number) => `${(whole > 0 ? Math.max(0, part / whole) * 100 : 0).toFixed(1)}%`;
const units = (amount: string, decimals: number) => Number(amount) / 10 ** decimals;
const symbolOf = (intentsId: string) => ASSETS.find((a) => a.intentsAssetId === intentsId)?.id ?? "?";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
  return j as T;
}

export function BuyPanel({ basket }: { basket: BuyPanelBasket }) {
  const { user, keyForBasket, signInNear, busy: authBusy } = useAuth();
  const wagmiConfig = useConfig();
  const [tokens, setTokens] = useState<PayToken[]>([]);
  const [amount, setAmount] = useState(String(Math.max(basket.minBuyUsd, 20)));
  const [payAsset, setPayAsset] = useState("");
  const [refund, setRefund] = useState("");
  const [phase, setPhase] = useState<Phase>("form");
  const [pre, setPre] = useState<BuyPreflight | null>(null);
  const [view, setView] = useState<OrderView | null>(null);
  // Buying as a gift: the bag goes into a new account whose key travels in the claim link.
  const [gift, setGift] = useState({ on: false, message: "", days: GIFT.defaultDays as number });
  const [giftMade, setGiftMade] = useState<{ code: string; link: string } | null>(null);
  // A gift of this bag started on this device but never paid (say the page reloaded mid-buy): offer to continue or
  // cancel it instead of making another (found in the round 1 test, 2026-11-17).
  const [unpaid, setUnpaid] = useState<{ code: string; orderId: number | null; createdAt: string } | null>(null);
  // An unfinished sell or withdrawal found on load. It is never resumed on its own: it sends money out of the bag, so
  // the user confirms where it goes first (security audit 2026-11-18, #1).
  const [pendingOut, setPendingOut] = useState<OrderView | null>(null);
  const confirmedRef = useRef<string[]>([]);
  const [step, setStep] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [legErrs, setLegErrs] = useState<Record<number, LegErr>>({});
  const router = useRouter();
  const doneStatus = view?.order.status;
  // A finished buy can change what the server renders (a creator's first buy takes the basket live, holdings and
  // TVL move), so re-render the page around the panel.
  useEffect(() => {
    if (doneStatus === "complete" || doneStatus === "partial") router.refresh();
  }, [doneStatus, router]);
  const keyRef = useRef<BasketKey | null>(null);
  const pickedToken = useRef(false); // the buyer chose a pay token; stop re-defaulting it
  const runRef = useRef<AbortController | null>(null);

  const [userPicked, setUserPicked] = useState(false);
  const wallet = useWalletBalances(user, tokens);
  // Until the buyer picks a token, pay with whatever they hold most of (by value) on their wallet's chains.
  const best = !userPicked && wallet.data?.size ? [...wallet.data].sort((a, b) => b[1].usd - a[1].usd)[0][0] : null;
  const activeAsset = best ?? payAsset;
  const token = tokens.find((t) => t.assetId === activeAsset);
  const canPayFrom = useCallback(
    (t: PayToken) => (user?.chain === "near" ? canPayFromNear(t) : user?.chain === "evm" ? canPayFromEvm(t) : false),
    [user?.chain],
  );
  // NEAR wallets pay wNEAR by wrapping native NEAR on the fly, so show it as NEAR.
  const tokenLabel = (t: PayToken) => (user?.chain === "near" && t.contract === "wrap.near" ? "NEAR" : t.symbol);
  const holding = token ? wallet.data?.get(token.assetId) : undefined;
  // "Use max": the holding in USD, less a little for gas when paying with a chain's own coin, capped at $1,000.
  const maxUsd = holding && token ? Math.max(0, Math.min(basket.maxBuyUsd ?? 1000, Math.floor((holding.usd * (token.contract && token.chain !== "near" ? 1 : 0.98) - (token.contract ? 0 : 0.5)) * 100) / 100)) : 0;
  const amountNum = Number(amount);

  const elig = useQuery({
    queryKey: ["eligibility", basket.id, user?.id ?? 0],
    queryFn: () => api<{ status: "ok" | "needs" | "blocked"; needs: string[]; reason?: string; text: Record<string, string> }>(`/api/eligibility?basketId=${basket.id}`),
    staleTime: 60_000,
  });

  useEffect(() => {
    api<{ tokens: PayToken[] }>("/api/pay-tokens")
      .then(({ tokens }) => {
        setTokens(tokens);
        const def = tokens.find((t) => t.symbol === "USDC" && t.chain === (user?.chain === "near" ? "near" : "arb")) ?? tokens[0];
        if (def) setPayAsset((cur) => (pickedToken.current && cur ? cur : def.assetId));
      })
      .catch(() => setErr("Couldn't load payment tokens."));
  }, [user?.chain]);

  useEffect(() => {
    if (!user) return;
    let live = true;
    api<{ gifts: { code: string; basketId: number; status: string; createdAt: string; valueUsd: number | null; lastOrder: { id: number; status: string } | null }[] }>("/api/gifts")
      .then(async ({ gifts }) => {
        for (const g of gifts) {
          if (g.basketId !== basket.id || g.status !== "funding" || (g.valueUsd ?? 0) > 0.01) continue;
          if (g.lastOrder && g.lastOrder.status !== "awaiting_deposit") continue;
          if (!(await giftKey(user.address, g.code).catch(() => null))) continue;
          if (live) setUnpaid({ code: g.code, orderId: g.lastOrder?.id ?? null, createdAt: g.createdAt });
          return;
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [user, basket.id]);

  // Refund address defaults to the signed-in wallet when the pay chain matches its family.
  const defaultRefund =
    !user || !token ? "" : (user.chain === "evm" && EVM.has(token.chain)) || (user.chain === "near" && token.chain === "near") ? user.address : "";
  const refundAddress = refund || defaultRefund;

  const keyFor = useCallback(async () => {
    if (!user) throw new Error("Sign in first.");
    const { k, mode } = await keyForBasket(basket.id);
    keyRef.current = k;
    return { k, mode };
  }, [user, keyForBasket, basket.id]);

  const run = useCallback(async (orderId: number, k: BasketKey, confirmed: string[] = []) => {
    confirmedRef.current = confirmed;
    runRef.current?.abort();
    const ac = new AbortController();
    runRef.current = ac;
    try {
      await driveOrder(orderId, k, {
        onUpdate: (v) => {
          setView(v);
          // A finished buy has nothing left to go wrong: drop errors from steps that went through after all.
          if (v.next === "done") {
            setErr(null);
            setLegErrs({});
          }
        },
        signal: ac.signal,
        confirmed,
        onLegError: (seq, msg, retryInS) =>
          setLegErrs((m) => {
            const next = { ...m };
            if (msg) next[seq] = { msg, retryAt: retryInS ? Date.now() + retryInS * 1000 : undefined };
            else delete next[seq];
            return next;
          }),
      });
    } catch (e) {
      if ((e as Error).name !== "AbortError") setErr((e as Error).message);
    }
  }, []);

  // Resume an open order for this basket after a reload.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    api<{ open: OrderView | null }>(`/api/orders?basketId=${basket.id}`)
      .then(async ({ open }) => {
        if (cancelled || !open) return;
        // Unpaid buys, sells and withdrawals wait for a click: a buy's payment details show only after this browser's
        // key matches the order's account (re-audit N10), and money leaving the bag needs the user to see where it goes.
        if (open.order.kind === "sell" || open.order.kind === "withdraw" || open.next === "deposit") {
          setPendingOut(open);
          return;
        }
        setView(open);
        setPhase("order");
        const { k } = await keyFor();
        if (!cancelled) void run(open.order.id, k);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      runRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, basket.id]);

  async function check() {
    setErr(null);
    setStep("Quoting every asset…");
    try {
      const r = await api<BuyPreflight & { minBuyUsd: number }>("/api/orders/preflight", {
        method: "POST",
        body: JSON.stringify({ weights: basket.assets, usd: amountNum, creatorFeeBps: basket.feeBps, agent: Boolean(basket.agentManaged) }),
      });
      setPre(r);
      setPhase("review");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setStep(null);
    }
  }

  async function continueGift() {
    if (!user || !unpaid) return;
    setErr(null);
    try {
      const k = await giftKey(user.address, unpaid.code);
      if (!k || !unpaid.orderId) throw new Error("This gift has no payment to continue. Cancel it and start again.");
      const v = await getOrder(unpaid.orderId);
      const deadline = v.order.deposit?.deadline ? Date.parse(v.order.deposit.deadline) : 0;
      if (v.order.status === "awaiting_deposit" && deadline && deadline < Date.now()) throw new Error("Its payment address has expired. Cancel it and start again.");
      keyRef.current = k;
      setGiftMade({ code: unpaid.code, link: giftLink(unpaid.code, k) });
      setView(v);
      setPhase("order");
      setUnpaid(null);
      void run(v.order.id, k);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  /** Where an unfinished sell or withdrawal sends money: its payout address, or each withdrawal step's address. */
  const outAddresses = (v: OrderView) => [...new Set([v.order.payoutAddress, ...v.legs.map((l) => l.recipient)].filter((x): x is string => !!x))];

  async function continueOut() {
    if (!pendingOut) return;
    const v = pendingOut;
    setErr(null);
    try {
      const { k } = await keyFor();
      if (k.accountId !== v.order.accountId) throw new Error("This order isn't for your account on this bag. Don't pay or continue it. Cancel it instead.");
      setPendingOut(null);
      setView(v);
      setPhase("order");
      void run(v.order.id, k, outAddresses(v));
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function cancelOrder(id: number) {
    setErr(null);
    try {
      await api(`/api/orders/${id}`, { method: "DELETE" });
      runRef.current?.abort();
      setPendingOut(null);
      setView(null);
      setPhase("form");
      setStep(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function cancelUnpaid() {
    if (!unpaid) return;
    setErr(null);
    try {
      await api(`/api/gifts/${unpaid.code}`, { method: "DELETE" });
      setUnpaid(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function buyGift() {
    if (!user || !token) return;
    setErr(null);
    setPhase("working");
    try {
      setStep("Making the gift's account…");
      const k = randomBasketKey();
      const made = await api<{ code: string }>("/api/gifts", {
        method: "POST",
        body: JSON.stringify({ basketId: basket.id, accountId: k.accountId, message: gift.message.trim() || null, days: gift.days, proof: ownershipProof(k) }),
      });
      await saveGiftKey(user.address, made.code, k);
      keyRef.current = k;
      if (!user.walletPubkey) throw new Error("No wallet key on file. Sign out and in again.");
      setStep("Adding your wallet as the recovery key…");
      await api("/api/relay/recovery", { method: "POST", body: JSON.stringify({ signed: signIntents(k, [{ intent: "add_public_key", public_key: user.walletPubkey }]) }) });
      setStep("Getting a deposit address…");
      const v = await api<OrderView>("/api/orders", {
        method: "POST",
        body: JSON.stringify({ basketId: basket.id, usd: amountNum, payAssetId: token.assetId, refundAddress, giftCode: made.code }),
      });
      setGiftMade({ code: made.code, link: giftLink(made.code, k) });
      setView(v);
      setPhase("order");
      void run(v.order.id, k);
    } catch (e) {
      setErr((e as Error).message);
      setPhase("review");
    } finally {
      setStep(null);
    }
  }

  async function buy() {
    if (gift.on) return buyGift();
    if (!user || !token) return;
    setErr(null);
    setPhase("working");
    try {
      setStep("Unlocking your basket key…");
      const { k, mode } = await keyFor();
      setStep("Registering your basket account…");
      const { position } = await api<{ position: { recoveryKeyAddedAt: string | null; agentKeyAddedAt?: string | null } }>("/api/positions", {
        method: "POST",
        body: JSON.stringify({ basketId: basket.id, accountId: k.accountId, keyMode: mode, proof: ownershipProof(k) }),
      });
      if (!position.recoveryKeyAddedAt) {
        if (!user.walletPubkey) throw new Error("No wallet key on file. Sign out and in again.");
        setStep("Adding your wallet as the recovery key…");
        await api("/api/relay/recovery", { method: "POST", body: JSON.stringify({ signed: signIntents(k, [{ intent: "add_public_key", public_key: user.walletPubkey }]) }) });
      }
      if (basket.agentManaged && !position.agentKeyAddedAt) {
        // Agent-managed basket: the agent's key joins the account so it can rebalance it (swaps only, checked in its code).
        const { key } = await api<{ key: { publicKey: string } | null }>("/api/agent/key");
        if (!key) throw new Error("This basket's agent isn't set up yet. Try again later.");
        setStep("Letting the agent manage this basket…");
        await api("/api/relay/agent", { method: "POST", body: JSON.stringify({ signed: signIntents(k, [{ intent: "add_public_key", public_key: key.publicKey }]) }) });
      }
      setStep("Getting a deposit address…");
      const v = await api<OrderView>("/api/orders", {
        method: "POST",
        body: JSON.stringify({ basketId: basket.id, usd: amountNum, payAssetId: token.assetId, refundAddress }),
      });
      setView(v);
      setPhase("order");
      void run(v.order.id, k);
    } catch (e) {
      setErr((e as Error).message);
      setPhase("review");
    } finally {
      setStep(null);
    }
  }

  async function payNow() {
    if (!view?.order.deposit || !token) return;
    setErr(null);
    try {
      setStep("Confirm the transfer in your wallet…");
      if (user?.chain === "near" && canPayFromNear(token)) {
        await payFromNear(user.address, token, view.order.deposit.address!, view.order.deposit.amountIn);
      } else {
        await payFromEvm(wagmiConfig, token, view.order.deposit.address!, view.order.deposit.amountIn);
      }
      setStep("Sent. Waiting for it to arrive…");
    } catch (e) {
      setStep(null);
      setErr((e as Error).message.split("\n")[0]);
    }
  }

  async function retry(seq: number) {
    if (!view || !keyRef.current) return;
    setErr(null);
    setLegErrs((m) => {
      const next = { ...m };
      delete next[seq];
      return next;
    });
    const leg = view.legs.find((l) => l.seq === seq);
    // A step that never started belongs to the runner: restart it with fresh tries instead of racing it from here.
    if (leg && (leg.status === "pending" || leg.status === "quoted")) {
      void run(view.order.id, keyRef.current);
      return;
    }
    try {
      await retryLeg(view.order.id, seq, keyRef.current, confirmedRef.current);
    } catch (e) {
      // Sent already (from another tab or the runner) is fine: the order view catches up on the next poll.
      const now = await getOrder(view.order.id).catch(() => null);
      const l = now?.legs.find((x) => x.seq === seq);
      if (!l || !["submitted", "success"].includes(l.status)) setErr((e as Error).message);
    }
    void run(view.order.id, keyRef.current);
  }

  // ---------- render ----------
  if (basket.status === "closed" || basket.status === "hidden") {
    return <Box title="Buy"><p className="text-sm text-muted">Closed to new buyers. Holders can still sell.</p></Box>;
  }
  if (elig.data?.status === "blocked") {
    return <Box title="Buy"><p className="text-sm text-muted">{elig.data.reason}</p></Box>;
  }
  if (!user) {
    return (
      <Box title="Buy">
        <p className="num text-sm text-muted">Minimum ${basket.minBuyUsd}. Pay with any token on any chain.</p>
        <button type="button" onClick={signInNear} className="btn btn-primary btn-block mt-4">
          Connect to buy
        </button>
        <p className="fine mt-3 text-center">EVM wallets: use Connect in the top bar.</p>
      </Box>
    );
  }

  const walletCanPay = !!token && (user?.chain === "near" ? canPayFromNear(token) : canPayFromEvm(token));
  // "Sent. Waiting for it to arrive…" belongs to the deposit step only.
  const orderStep = step?.startsWith("Sent.") && view && view.order.status !== "awaiting_deposit" ? null : step;
  if (phase === "order" && view) {
    const box = <OrderBox view={view} token={token} canPay={walletCanPay} onPay={payNow} onRetry={retry} onCancel={giftMade ? undefined : () => void cancelOrder(view.order.id)} step={orderStep} err={err} legErrs={legErrs} />;
    if (!giftMade) return box;
    const done = view.order.status === "complete" || view.order.status === "partial";
    return (
      <div className="grid gap-4">
        <GiftLinkBox link={giftMade.link} ready={done} />
        {box}
      </div>
    );
  }

  if (elig.data?.status === "needs") {
    return <Attest needs={elig.data.needs} text={elig.data.text} onDone={() => void elig.refetch()} />;
  }

  const tooSmall = amountNum < basket.minBuyUsd;
  const maxBuy = basket.maxBuyUsd ?? 1000;
  const tooBig = amountNum > maxBuy;

  return (
    <Box title="Buy">
      <div className="grid gap-4">
        {pendingOut && (
          <div className="callout callout-warn grid gap-3 text-sm">
            {pendingOut.order.kind === "buy" ? (
              <p>You have an unpaid buy of ${pendingOut.order.usdIn ?? "?"} on this bag. Continue to see where to pay, or cancel it.</p>
            ) : (
              <p>
                This bag has an unfinished {pendingOut.order.kind === "sell" ? "sale" : "withdrawal"} that pays out to{" "}
                {outAddresses(pendingOut).map((a, i) => (
                  <span key={a}>
                    {i > 0 && ", "}
                    <span className="num break-all font-semibold">{a}</span>
                  </span>
                ))}
                . Continue only if you started it and that address is yours.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void continueOut()}>
                Continue it
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancelOrder(pendingOut.order.id)}>
                Cancel it
              </button>
            </div>
            {err && <p className="text-xs text-loss">{err}</p>}
          </div>
        )}
        {unpaid && (
          <div className="callout grid gap-3 text-sm">
            <p>You started a gift of this bag on {unpaid.createdAt.slice(0, 10)} and haven&apos;t paid for it yet.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void continueGift()}>
                Continue it
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancelUnpaid()}>
                Cancel it
              </button>
            </div>
            {err && <p className="text-xs text-loss">{err}</p>}
          </div>
        )}
        <label className="field">
          <span className="label">Amount (USD)</span>
          <input
            id="buy-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value.replace(/[^0-9.]/g, ""));
              setPhase("form");
            }}
            className="input input-lg"
          />
          <span className="flex items-center justify-between gap-2">
            <span className={`num whitespace-nowrap text-[11px] ${tooSmall || tooBig ? "text-loss" : "text-faint"}`}>
              Min ${basket.minBuyUsd} · max ${maxBuy.toLocaleString("en-US")}
            </span>
            {holding && token && (
              <span className="num flex items-center gap-2 whitespace-nowrap text-[11px] text-faint">
                <span title={`$${holding.usd.toFixed(2)}`}>
                  {holding.amount.toLocaleString(undefined, { maximumFractionDigits: holding.amount < 1 ? 4 : 2 })} {tokenLabel(token)}
                </span>
                {maxUsd >= basket.minBuyUsd && (
                  <button
                    type="button"
                    className="chip !h-6 !px-2 text-[11px]"
                    onClick={() => {
                      setAmount(maxUsd.toFixed(2));
                      setPhase("form");
                    }}
                  >
                    Use max
                  </button>
                )}
              </span>
            )}
          </span>
        </label>

        <div className="field">
          <span className="label">Pay with</span>
          {tokens.length === 0 ? (
            <div role="status" className="input flex items-center">
              <span className="sr-only">Loading payment tokens</span>
              <Skeleton className="h-3 w-40" />
            </div>
          ) : (
          <TokenPicker
            tokens={tokens}
            value={activeAsset}
            onChange={(id) => {
              pickedToken.current = true;
              setUserPicked(true);
              setPayAsset(id);
              setRefund("");
              setPhase("form");
            }}
            canPayFrom={user ? canPayFrom : undefined}
            balances={wallet.data}
            label={tokenLabel}
            idPrefix="buy"
          />
          )}
          {wallet.isFetching && !wallet.data && <Skeleton className="h-3 w-32" />}
        </div>

        {token && !defaultRefund && (
          <label className="field">
            <span className="label">Your {CHAIN_NAMES[token.chain] ?? token.chain} address for refunds</span>
            <input id="buy-refund" value={refund} onChange={(e) => setRefund(e.target.value.trim())} className="input num text-xs" />
          </label>
        )}

        {basket.status === "live" && (
          <div className="grid gap-3">
            <label className="flex cursor-pointer items-center gap-3 text-sm">
              <input type="checkbox" className="check" checked={gift.on} onChange={(e) => setGift({ ...gift, on: e.target.checked })} />
              Buy it as a gift
            </label>
            {gift.on && (
              <div className="grid gap-3 rounded-[var(--r-sm)] border border-[var(--line)] p-3">
                <label className="field">
                  <span className="label">Message (optional)</span>
                  <textarea
                    rows={2}
                    maxLength={GIFT.messageMax}
                    value={gift.message}
                    onChange={(e) => setGift({ ...gift, message: e.target.value })}
                    className="input py-2"
                    placeholder="Happy birthday!"
                  />
                </label>
                <label className="field">
                  <span className="label">Claim within</span>
                  <select className="input" value={gift.days} onChange={(e) => setGift({ ...gift, days: Number(e.target.value) })}>
                    {[7, 14, 30, 60, 90].map((d) => (
                      <option key={d} value={d}>
                        {d} days
                      </option>
                    ))}
                  </select>
                </label>
                <p className="fine">
                  You get a link to send. Whoever opens it and signs in with a wallet gets the bag. Treat the link like cash. Until it&apos;s claimed the bag is still yours, and you can take it back
                  from your portfolio at any time.
                </p>
              </div>
            )}
          </div>
        )}

        {phase === "review" && pre && <Review pre={pre} usdIn={amountNum} />}

        {err && <p className="callout callout-warn text-xs text-loss">{err}</p>}
        {(step || authBusy) && (
          <p className="num flex items-center gap-2 text-xs text-accent-fg">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent-fg/30 border-t-accent-fg" aria-hidden />
            {step ?? authBusy}
          </p>
        )}

        {phase !== "review" ? (
          <button
            type="button"
            disabled={!token || tooSmall || tooBig || !refundAddress || !!step}
            onClick={check}
            className="btn btn-secondary btn-block"
          >
            Check prices
          </button>
        ) : (
          <button
            type="button"
            disabled={!pre?.ok || !!step || phase !== "review"}
            onClick={buy}
            className="btn btn-primary btn-block"
          >
            {gift.on ? "Gift it" : "Bag it"} · {usd(amountNum)}
          </button>
        )}
        <p className="fine">
          {basket.agentManaged ? (
            <>
              Your basket sits in its own NEAR Intents account. Buying lets this basket&rsquo;s AI agent rebalance it: its key can only swap
              between the basket&rsquo;s assets inside your account, never send funds out. Your browser key and wallet keep full control, and your
              wallet can remove the agent at any time.
            </>
          ) : (
            "Your basket sits in its own NEAR Intents account. Only your browser key and your wallet can move it."
          )}
        </p>
      </div>
    </Box>
  );
}

function GiftLinkBox({ link, ready }: { link: string; ready: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <Box title="Your gift link">
      {ready ? (
        <div className="grid gap-3">
          <code className="break-all rounded-[var(--r-sm)] bg-[var(--surface-2)] px-3 py-2 font-mono text-[12px]">{link}</code>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={async () => {
              await navigator.clipboard.writeText(link).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Copied" : "Copy link"}
          </button>
          <p className="fine">Anyone with this link can claim the gift, so send it only to them. You can copy it again from your portfolio on this device.</p>
        </div>
      ) : (
        <p className="text-sm text-muted">The link appears here once the buy finishes.</p>
      )}
    </Box>
  );
}

function Attest({ needs, text, onDone }: { needs: string[]; text: Record<string, string>; onDone: () => void }) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState<string | null>(null);
  const all = needs.every((n) => checked[n]);
  return (
    <Box title="Before your first buy">
      <div className="grid gap-3">
        {needs.map((n) => (
          <label key={n} htmlFor={`attest-${n}`} className="flex cursor-pointer gap-3 rounded-[var(--r-sm)] border border-[var(--line)] bg-[var(--layer-1)] p-3 text-xs leading-relaxed text-muted hover:border-[var(--line-strong)]">
            <input id={`attest-${n}`} type="checkbox" checked={!!checked[n]} onChange={(e) => setChecked((c) => ({ ...c, [n]: e.target.checked }))} className="check mt-0.5" />
            <span>{text[n]}</span>
          </label>
        ))}
        {err && <p className="text-xs text-loss">{err}</p>}
        <button
          type="button"
          disabled={!all}
          onClick={async () => {
            try {
              await api("/api/eligibility", { method: "POST", body: JSON.stringify({ items: needs }) });
              onDone();
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
          className="btn btn-secondary btn-block"
        >
          I agree
        </button>
      </div>
    </Box>
  );
}

function Review({ pre, usdIn }: { pre: BuyPreflight; usdIn: number }) {
  const fee = (Number(pre.fees.creatorFee) + Number(pre.fees.platformFee)) / 1e6;
  const swapCost = Math.max(0, Number(pre.fees.netUsdc) / 1e6 - pre.estValueUsd);
  return (
    <div className="well grid gap-2 p-4">
      <Row k="Creator fee" v={usd(Number(pre.fees.creatorFee) / 1e6)} />
      <Row k="Platform fee" v={usd(Number(pre.fees.platformFee) / 1e6)} />
      {/* With a blocked leg the estimate would count that leg as lost, which reads like losing the money. Nothing is charged. */}
      <Row k="Est. swap cost" v={pre.ok ? `${usd(swapCost)} · ${pctOf(swapCost, Number(pre.fees.netUsdc) / 1e6)}` : "—"} />
      <Row k="You hold ≈" v={pre.ok ? usd(pre.estValueUsd) : "—"} strong />
      {/* The round trip: what this bag would return if sold the moment it's bought, fees and both swaps included. */}
      {pre.ok && pre.sellBackUsd != null && usdIn > 0 && (
        <Row k="Sold straight back ≈" v={`${usd(pre.sellBackUsd)} · −${pctOf(usdIn - pre.sellBackUsd, usdIn)}`} />
      )}
      {!pre.ok && <p className="text-xs text-muted">This basket can&rsquo;t be bought until every asset can be quoted both ways. Nothing has been charged.</p>}
      <div className="mt-1 grid gap-1.5 border-t border-[var(--line)] pt-3">
        <div className="num flex justify-between gap-2 text-[10px] uppercase tracking-wide text-faint">
          <span>Asset</span>
          <span>You get · cost vs {pre.legs.some((l) => l.venue === "rhea") ? "market/pool" : "market"}</span>
        </div>
        {pre.legs.map((l) => {
          const thin = getAsset(l.assetId).maxLegUsd;
          return (
            <div key={l.assetId} className="num flex justify-between gap-2 text-[11px] text-muted">
              <span className="flex items-center gap-1.5">
                <AssetTag id={l.assetId} size={14} />
                {l.venue === "rhea" && <span className="text-faint">via Rhea</span>}
                {thin && <span className="text-faint" title={`Trades thinly: up to $${thin} of it per buy`}>thin</span>}
              </span>
              <span className={l.ok ? (l.guard?.verdict === "warn" ? "text-accent-fg" : "") : "text-loss"}>
                {l.ok ? (l.amountOutUsd != null ? usd(l.amountOutUsd) : "—") : "blocked"}
                {l.guard && l.ok ? ` · ${(Math.max(0, l.guard.deviation) * 100).toFixed(1)}%` : ""}
              </span>
            </div>
          );
        })}
      </div>
      {pre.legs.some((l) => l.venue === "rhea") && <MemeNotice compact />}
      {pre.blockedBy.map((b) => (
        <p key={b} className="callout callout-warn text-xs text-loss">{b}</p>
      ))}
      {pre.warnings.map((w) => (
        <p key={w} className="text-xs text-accent-fg">{w}</p>
      ))}
      {fee > 0 && usdIn > 0 && <p className="fine">Fees are {((fee / usdIn) * 100).toFixed(2)}% of the buy, paid on-chain to the creator and the platform.</p>}
    </div>
  );
}

/** A step that couldn't start. `retryAt`: the runner tries it again by itself then (no liquidity right now). */
type LegErr = { msg: string; retryAt?: number };

function OrderBox({ view, token, canPay, onPay, onRetry, onCancel, step, err, legErrs }: { view: OrderView; token?: PayToken; canPay: boolean; onPay: () => void; onRetry: (seq: number) => void; onCancel?: () => void; step: string | null; err: string | null; legErrs: Record<number, LegErr> }) {
  const o = view.order;
  const dep = o.deposit;
  type St = "done" | "now" | "todo" | "bad";
  const isBuy = o.kind === "buy";
  // Sells, withdrawals and resets resumed on this page: their own steps, worked out from the legs.
  const groupState = (legs: typeof view.legs, before: St): St =>
    legs.some((l) => l.status === "failed" || l.status === "refunded") ? "bad" : legs.every((l) => l.status === "success") ? "done" : before === "done" ? "now" : "todo";
  const swaps = view.legs.filter((l) => !l.isPayout);
  const payouts = view.legs.filter((l) => l.isPayout);
  const swapState = swaps.length ? groupState(swaps, "done") : "done";
  const steps: [string, St][] = isBuy
    ? [
        ["Deposit", o.status === "awaiting_deposit" ? "now" : ["refunded", "failed"].includes(o.status) && !view.legs.length ? "bad" : "done"],
        ["Fees", o.status === "awaiting_deposit" ? "todo" : o.status === "funded" ? "now" : "done"],
        ["Swaps", ["complete"].includes(o.status) ? "done" : o.status === "partial" ? "bad" : ["fees_paid", "legs_running"].includes(o.status) ? "now" : "todo"],
      ]
    : [
        ...(swaps.length ? ([[o.kind === "withdraw" ? "Transfers" : "Swaps", swapState]] as [string, St][]) : []),
        ...(payouts.length ? ([["Payout", groupState(payouts, swapState)]] as [string, St][]) : []),
      ];
  const words: Record<string, [string, string, string]> = {
    buy: ["Buying", "Bagged", "Partly bought"],
    sell: ["Selling", "Sold", "Partly sold"],
    withdraw: ["Withdrawing", "Withdrawn", "Partly withdrawn"],
    reset: ["Rebalancing", "Rebalanced", "Partly rebalanced"],
  };
  const [running, finished, partly] = words[o.kind] ?? words.buy;
  return (
    <Box title={o.status === "complete" ? finished : o.status === "partial" ? partly : o.status === "refunded" ? "Refunded" : o.status === "failed" ? "Failed" : running}>
      <ol className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.max(1, steps.length)}, minmax(0, 1fr))` }}>
        {steps.map(([label, st]) => (
          <li
            key={label}
            className={`flex flex-col gap-2 rounded-[var(--r-sm)] border p-2.5 font-mono text-[11px] ${
              st === "done" ? "border-gain/30 bg-[var(--gain-soft)] text-gain" : st === "now" ? "border-[var(--accent-line)] bg-[var(--accent-soft)] text-accent-fg" : st === "bad" ? "border-loss/40 bg-[var(--loss-soft)] text-loss" : "border-[var(--line)] text-faint"
            }`}
          >
            <span className={`grid h-5 w-5 place-items-center rounded-full text-[10px] ${st === "done" ? "bg-gain text-bg" : st === "now" ? "bg-accent text-accent-ink motion-safe:animate-pulse" : st === "bad" ? "bg-loss text-bg" : "border border-[var(--line-strong)]"}`}>
              {st === "done" ? "✓" : st === "bad" ? "×" : ""}
            </span>
            {label}
          </li>
        ))}
      </ol>

      {o.status === "awaiting_deposit" && dep && (
        <div className="mt-4 grid gap-3">
          <p className="text-sm">
            Send <span className="num font-semibold text-accent-fg">{dep.amountInFormatted} {token?.symbol ?? ""}</span>
            {token ? <> on {CHAIN_NAMES[token.chain] ?? token.chain}</> : null} to:
          </p>
          <Copyable value={dep.address ?? ""} />
          {dep.memo && (
            <>
              <p className="text-xs text-loss">Include this memo or the deposit is lost:</p>
              <Copyable value={dep.memo} />
            </>
          )}
          <p className="fine">
            Arrives in about {Math.max(1, Math.round((dep.timeEstimate ?? 60) / 60))} min after it confirms. Send it before {dep.deadline ? new Date(dep.deadline).toLocaleTimeString() : "the quote expires"}.
            Keep this tab open, or come back here to finish.
          </p>
          {canPay && (
            <button type="button" onClick={onPay} disabled={!!step} className="btn btn-primary btn-block">
              Pay from wallet
            </button>
          )}
          {onCancel && (
            <button type="button" onClick={onCancel} disabled={!!step} className="btn btn-ghost btn-sm justify-self-center">
              Cancel this order
            </button>
          )}
        </div>
      )}

      {view.legs.length > 0 && (
        <div className="well mt-4 grid gap-2 p-3">
          {view.legs.map((l) => {
            const sym = l.isPayout ? "Payout" : symbolOf(l.assetTo);
            const tone = l.status === "success" ? "text-gain" : l.status === "refunded" || l.status === "failed" ? "text-loss" : "text-muted";
            const le = legErrs[l.seq];
            const stuck = (l.status === "pending" || l.status === "quoted") && le && !le.retryAt;
            const waiting = (l.status === "pending" || l.status === "quoted") && le?.retryAt;
            return (
              <div key={l.seq} className="num grid gap-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  {l.isPayout || sym === "?" ? <span>{sym}</span> : <AssetTag id={sym} size={14} />}
                  <span className={tone}>
                    {l.status === "success" && l.amountOutActual && sym !== "?" && !l.isPayout
                      ? `${tokenAmount(units(l.amountOutActual, getAsset(sym).decimals))} ${sym}`
                      : l.status}
                    {(l.status === "refunded" || l.status === "failed" || stuck) && (
                      <button type="button" onClick={() => onRetry(l.seq)} className="btn btn-secondary btn-sm ml-2 min-h-0 px-2.5 py-1">
                        retry
                      </button>
                    )}
                  </span>
                </div>
                {stuck && <p className="text-[11px] leading-snug text-loss">{le.msg}</p>}
                {waiting && <p className="text-[11px] leading-snug text-muted">No solver is quoting this right now. Trying again by itself…</p>}
                {!stuck && l.venue === "rhea" && (l.status === "refunded" || l.status === "failed") && l.error && <p className="text-[11px] leading-snug text-loss">{l.error}</p>}
                {l.venue === "rhea" && l.txHash && (
                  <a href={`https://nearblocks.io/txns/${l.txHash}`} target="_blank" rel="noreferrer" className="text-[11px] text-faint underline">
                    Rhea swap tx
                  </a>
                )}
              </div>
            );
          })}
        </div>
      )}

      {o.status === "refunded" && <p className="mt-3 text-xs text-muted">The deposit swap was refunded to {o.payAsset ? "your refund address" : "you"}.</p>}
      {o.status === "complete" && (
        <Link href="/portfolio" className="btn btn-secondary btn-block mt-4">
          View portfolio
        </Link>
      )}
      {err && <p className="callout callout-warn mt-3 text-xs text-loss">{err}</p>}
      {step && (
        <p className="num mt-3 flex items-center gap-2 text-xs text-accent-fg">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent-fg/30 border-t-accent-fg" aria-hidden />
          {step}
        </p>
      )}
      <p className="fine mt-4 break-all">Account {o.accountId}</p>
    </Box>
  );
}

function Copyable({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => navigator.clipboard?.writeText(value).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1200))).catch(() => {})}
      className="num flex w-full items-center justify-between gap-3 break-all rounded-[var(--r-sm)] border border-[var(--line-strong)] bg-[var(--surface)] px-3.5 py-3 text-left text-xs transition-colors hover:border-[var(--accent-line)]"
    >
      <span className="min-w-0">{value}</span> <span className={`badge shrink-0 ${copied ? "badge-gain" : ""}`}>{copied ? "copied" : "copy"}</span>
    </button>
  );
}

function Row({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className="num flex justify-between text-xs">
      <span className="text-muted">{k}</span>
      <span className={strong ? "font-semibold text-accent-fg" : "text-text"}>{v}</span>
    </div>
  );
}

function Box({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card card-ticks p-5">
      <div className="mb-4 flex items-center justify-between">
        <div className="display text-2xl">{title}</div>
      </div>
      {children}
    </div>
  );
}

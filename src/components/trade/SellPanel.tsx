"use client";
// Sell 25/50/75/100% of a basket position, paid out in any token on any chain (spec §5.5). No fees on sells.
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/Skeleton";
import { ASSETS } from "@/lib/assets";
import { useAuth } from "@/lib/client/auth";
import { driveOrder } from "@/lib/client/order-runner";
import type { PayToken } from "@/lib/client/pay";
import { CHAIN_NAMES, TokenPicker } from "./TokenPicker";
import type { OrderView } from "@/lib/trade/orders";
import { AssetTag } from "@/components/AssetLogo";

const EVM = new Set(["eth", "arb", "base", "op", "pol", "bsc"]);

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
  return j as T;
}

const PCTS = [25, 50, 75, 100];

interface SellPreview {
  legs: { assetId: string; usdOut?: number; marketUsd?: number; deviation?: number; problem?: string }[];
  usdc: number;
  totalUsd: number | null;
  marketUsd: number | null;
  problems: string[];
}

const usd = (x: number) => `$${x.toFixed(2)}`;
const pctText = (x: number) => `${(Math.max(0, x) * 100).toFixed(1)}%`;

/** The live quote for this sell: what each asset sells for and how far under the market price that is. */
function SellQuote({ quote, quoting, onRefresh }: { quote: SellPreview | null; quoting: boolean; onRefresh: () => void }) {
  if (!quote) {
    return quoting ? (
      <div role="status" className="well grid gap-2 p-3">
        <span className="sr-only">Quoting every asset</span>
        <Skeleton className="h-3 w-32" />
        <Skeleton className="h-3 w-48" />
      </div>
    ) : null;
  }
  const cost = quote.totalUsd != null && quote.marketUsd != null ? quote.marketUsd - quote.totalUsd : null;
  return (
    <div className={`well grid gap-2 p-3 ${quoting ? "opacity-60" : ""}`}>
      <div className="num flex justify-between text-xs">
        <span className="text-muted">You get ≈</span>
        <span className="font-medium">{quote.totalUsd != null ? usd(quote.totalUsd) : "—"}</span>
      </div>
      {cost != null && quote.marketUsd! > 0 && (
        <div className="num flex justify-between text-xs">
          <span className="text-muted">Swap cost vs market</span>
          <span>
            {usd(Math.max(0, cost))} · {pctText(cost / quote.marketUsd!)}
          </span>
        </div>
      )}
      <div className="grid gap-1.5 border-t border-[var(--line)] pt-2">
        {quote.legs.map((l) => (
          <div key={l.assetId} className="num flex justify-between gap-2 text-[11px] text-muted">
            <AssetTag id={l.assetId} size={14} />
            <span className={l.problem ? "text-loss" : (l.deviation ?? 0) > 0.015 ? "text-accent-fg" : ""}>
              {l.problem ? "can't sell now" : l.usdOut != null ? `${usd(l.usdOut)} · ${pctText(l.deviation ?? 0)} cost` : "—"}
            </span>
          </div>
        ))}
        {quote.usdc > 0 && (
          <div className="num flex justify-between gap-2 text-[11px] text-muted">
            <AssetTag id="USDC" size={14} />
            <span>{usd(quote.usdc)}</span>
          </div>
        )}
      </div>
      {quote.problems.map((p) => (
        <p key={p} className="callout callout-warn text-xs text-loss">
          {p}
        </p>
      ))}
      <button type="button" onClick={onRefresh} disabled={quoting} className="justify-self-start text-[11px] text-faint underline underline-offset-2 hover:text-muted">
        {quoting ? "Quoting…" : "Refresh quote"}
      </button>
    </div>
  );
}

/** The asset that stops a partial sell: some leg would fall under 1Click's minimum swap for that asset. */
function blockerFor(pct: number, holdings: { assetId: string; valueUsd: number }[]) {
  if (pct === 100) return null;
  for (const h of holdings) {
    const min = ASSETS.find((a) => a.id === h.assetId)?.minLegUsd ?? 0;
    const leg = (h.valueUsd * pct) / 100;
    if (leg > 0.01 && leg < min) return { assetId: h.assetId, leg, min };
  }
  return null;
}

export function SellPanel({ positionId, basketId, holdings = [], onDone }: { positionId: number; basketId: number; holdings?: { assetId: string; valueUsd: number }[]; onDone?: () => void }) {
  const { user, keyForBasket, approvePayout } = useAuth();
  const [tokens, setTokens] = useState<PayToken[]>([]);
  const [pct, setPct] = useState(100);
  const [payout, setPayout] = useState("");
  const [address, setAddress] = useState("");
  const [view, setView] = useState<OrderView | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{ tokens: PayToken[] }>("/api/pay-tokens").then(({ tokens }) => {
      setTokens(tokens);
      const def = tokens.find((t) => t.symbol === "USDC" && t.chain === (user?.chain === "near" ? "near" : "arb")) ?? tokens[0];
      if (def) setPayout((c) => c || def.assetId);
    });
  }, [user?.chain]);

  // What this sell would pay right now, leg by leg (dry quotes, no money moves). Refreshed when the percentage changes.
  const preview = useQuery({
    queryKey: ["sell-preview", positionId, pct],
    queryFn: () => api<SellPreview>("/api/orders/sell/preview", { method: "POST", body: JSON.stringify({ positionId, pct }) }),
    enabled: Boolean(user) && !view,
    staleTime: 30_000,
    retry: false,
  });
  const quote = preview.data ?? null;
  const quoting = preview.isFetching;

  const token = tokens.find((t) => t.assetId === payout);
  const defaultAddr = useMemo(() => {
    if (!user || !token) return "";
    if (user.chain === "evm" && EVM.has(token.chain)) return user.address;
    if (user.chain === "near" && token.chain === "near") return user.address;
    return "";
  }, [user, token]);
  const to = address || defaultAddr;

  async function sell() {
    if (!user || !token) return;
    setErr(null);
    try {
      setStep("Unlocking your basket key…");
      const { k } = await keyForBasket(basketId);
      const approval = await approvePayout(positionId, [to], [token.chain]);
      setStep("Quoting every asset…");
      const v = await api<OrderView>("/api/orders/sell", { method: "POST", body: JSON.stringify({ positionId, pct, payoutAssetId: token.assetId, payoutAddress: to, approval }) });
      setView(v);
      setStep("Selling…");
      const final = await driveOrder(v.order.id, k, { onUpdate: setView, confirmed: [to] });
      setStep(null);
      if (final.order.status === "complete") onDone?.();
    } catch (e) {
      setStep(null);
      setErr((e as Error).message);
    }
  }

  return (
    <div className="grid gap-3.5">
      <div className="seg seg-fill" role="group" aria-label="How much to sell">
        {PCTS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setPct(p)}
            disabled={!!blockerFor(p, holdings)}
            aria-pressed={pct === p}
            className="seg-item"
          >
            {p}%
          </button>
        ))}
      </div>
      {blockerFor(25, holdings) && (
        <p className="fine">
          {blockerFor(25, holdings)!.assetId} trades in swaps of at least ${blockerFor(25, holdings)!.min}, so this bag can be sold{" "}
          {PCTS.filter((p) => !blockerFor(p, holdings)).length === 1 ? "only in full" : `in ${PCTS.filter((p) => !blockerFor(p, holdings)).map((p) => `${p}%`).join(", ")} steps`}.
        </p>
      )}
      {tokens.length ? (
        <TokenPicker tokens={tokens} value={payout} onChange={(id) => (setPayout(id), setAddress(""))} mode="receive" idPrefix={`sell-${positionId}`} />
      ) : (
        <div role="status" className="input flex items-center">
          <span className="sr-only">Loading payout tokens</span>
          <Skeleton className="h-3 w-40" />
        </div>
      )}
      {token && !defaultAddr && (
        <input id={`sell-addr-${positionId}`} placeholder={`Your ${CHAIN_NAMES[token.chain] ?? token.chain} address`} value={address} onChange={(e) => setAddress(e.target.value.trim())} className="input num text-xs" />
      )}
      {!view && <SellQuote quote={quote} quoting={quoting} onRefresh={() => void preview.refetch()} />}
      {view && (
        <div className="well grid gap-2 p-3">
          {view.legs.map((l) => (
            <div key={l.seq} className="num flex justify-between text-xs">
              <span className="text-muted">{l.isPayout ? "Payout" : `Swap ${l.seq + 1}`}</span>
              <span className={l.status === "success" ? "text-gain" : ["refunded", "failed"].includes(l.status) ? "text-loss" : "text-muted"}>{l.status}</span>
            </div>
          ))}
        </div>
      )}
      {err && <p className="callout callout-warn text-xs text-loss">{err}</p>}
      {step && (
        <p className="num flex items-center gap-2 text-xs text-accent-fg">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent-fg/30 border-t-accent-fg" aria-hidden />
          {step}
        </p>
      )}
      <button type="button" disabled={!token || !to || !!step || !!quote?.problems.length} onClick={sell} className="btn btn-primary btn-block">
        DUMP {pct}%
      </button>
      <p className="fine text-center">No fees on selling. Only the swap cost.</p>
    </div>
  );
}

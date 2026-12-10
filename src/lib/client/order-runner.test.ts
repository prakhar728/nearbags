import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/intents/payload", () => ({ signRaw: () => ({ signed: true }), signIntents: () => ({ signed: true }) }));
vi.mock("@/lib/intents/rpc", () => ({ balancesOf: async () => ["0"] }));
vi.mock("@/lib/intents/expect", () => ({
  checkFees: () => null,
  checkRheaPayload: () => null,
  checkOneClickPayload: () => ({ depositAddress: "dep", amount: "1" }),
  checkQuoteRecord: () => null,
}));

import { driveOrder, NO_LIQUIDITY_WAITS } from "./order-runner";

const key = { accountId: "acct" } as never;
const leg = { seq: 0, assetFrom: "a", assetTo: "b", amountIn: "1", isPayout: false, recipient: null, venue: "oneclick", status: "pending", ready: true };
const view = (done: boolean) => ({ order: { id: 1, accountId: "acct" }, legs: [done ? { ...leg, status: "success", ready: false } : leg], next: done ? "done" : "run_legs" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("driveOrder", () => {
  it("keeps trying a step no solver quotes, then runs it", async () => {
    vi.useFakeTimers();
    let intentCalls = 0;
    let submitted = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/intent")) {
        intentCalls++;
        return intentCalls <= 2 ? json({ error: "No liquidity for this swap right now." }, 503) : json({ payload: "p", accountId: "acct" });
      }
      if (url.includes("/submit")) {
        submitted = true;
        return json({});
      }
      if (url.includes("1click.chaindefuser.com")) return json({});
      return json(view(submitted));
    }));
    const errs: [string | null, number | undefined][] = [];
    const run = driveOrder(1, key, { onUpdate: () => {}, pollMs: 1000, onLegError: (_s, m, r) => errs.push([m, r]) });
    await vi.advanceTimersByTimeAsync((NO_LIQUIDITY_WAITS[0] + NO_LIQUIDITY_WAITS[1] + 10) * 1000);
    const v = await run;
    expect(v.next).toBe("done");
    expect(intentCalls).toBe(3);
    expect(errs).toEqual([
      ["No liquidity for this swap right now.", NO_LIQUIDITY_WAITS[0]],
      ["No liquidity for this swap right now.", NO_LIQUIDITY_WAITS[1]],
      [null, undefined],
    ]);
  });

  it("gives up after about four minutes and leaves a retry to the user", async () => {
    vi.useFakeTimers();
    let intentCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/intent")) {
        intentCalls++;
        return json({ error: "No liquidity for this swap right now." }, 503);
      }
      return json(view(false));
    }));
    const errs: (number | undefined)[] = [];
    const ac = new AbortController();
    const run = driveOrder(1, key, { onUpdate: () => {}, pollMs: 1000, signal: ac.signal, onLegError: (_s, _m, r) => errs.push(r) }).catch((e) => e);
    const total = NO_LIQUIDITY_WAITS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync((total + 120) * 1000);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await run;
    // Every wait, then the plain tries (2) with no automatic wait: the screen shows a retry button.
    expect(intentCalls).toBe(NO_LIQUIDITY_WAITS.length + 2);
    expect(errs.slice(-2)).toEqual([undefined, undefined]);
  });
});

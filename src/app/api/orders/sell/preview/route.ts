// What a sell would pay right now: every leg dry-quoted for USDC, with its cost against the market. No money moves.
import { rateLimit } from "@/lib/ratelimit";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { handle, HttpError, requireSession } from "@/lib/auth/session";
import { getBasketById } from "@/lib/baskets";
import { quoteSell } from "@/lib/trade/orders";

const Body = z.object({
  positionId: z.number().int().positive(),
  pct: z.number().int(),
});

export async function POST(request: Request) {
  return handle(async () => {
    const s = await requireSession();
    await rateLimit("sell-preview", 20, 60_000, String(s.userId));
    const p = Body.safeParse(await request.json());
    if (!p.success || ![25, 50, 75, 100].includes(p.data.pct)) throw new HttpError(400, "Malformed sell preview.");
    const [position] = await db().select().from(schema.positions).where(eq(schema.positions.id, p.data.positionId));
    if (!position || position.userId !== s.userId) throw new HttpError(404, "Position not found.");
    const basket = await getBasketById(position.basketId);
    if (!basket) throw new HttpError(404, "Basket not found.");
    const { legs, usdcStart, problems } = await quoteSell(position.accountId, basket.assets.map((a) => a.assetId), p.data.pct);
    const usdc = Number(usdcStart) / 1e6;
    const quoted = legs.every((l) => l.usdOut != null);
    return Response.json(
      {
        legs: legs.map(({ assetId, usdOut, marketUsd, deviation, problem }) => ({ assetId, usdOut, marketUsd, deviation, problem })),
        usdc,
        // Totals only when every leg quoted, so a missing leg never reads as money lost.
        totalUsd: quoted ? usdc + legs.reduce((s, l) => s + l.usdOut!, 0) : null,
        marketUsd: quoted ? usdc + legs.reduce((s, l) => s + (l.marketUsd ?? l.usdOut!), 0) : null,
        problems,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}

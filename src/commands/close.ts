import { z } from "incur";
import { coinSchema } from "../lib/schemas.js";
import {
  getExchange,
  getAssetIndex,
  getMidPrice,
  getRealCoinName,
  getInfo,
  getWalletAddress,
} from "../lib/client.js";
import { removeCoinState } from "../lib/state.js";
import { marketSlippagePrice } from "../lib/pricing.js";

type OpenOrder = Awaited<ReturnType<ReturnType<typeof getInfo>["frontendOpenOrders"]>>[number];

async function cancelOpenOrders(
  coin: string,
  assetIndex: number,
  shouldCancel: (order: OpenOrder) => boolean = () => true,
): Promise<number> {
  const openOrders = await getInfo().frontendOpenOrders({ user: getWalletAddress() });
  const orders = openOrders.filter((o) => o.coin === coin && shouldCancel(o));
  if (orders.length > 0) {
    await getExchange().cancel({
      cancels: orders.map((o) => ({ a: assetIndex, o: o.oid })),
    });
  }
  return orders.length;
}

export const closeCommand = {
  description: "Close position at market (reduce-only) and cancel its orders",
  args: z.object({
    coin: coinSchema,
    size: z.coerce.number().positive().optional().describe("Partial close size in base currency units (omit for full close)"),
  }),
  async run(c: { args: { coin: string; size?: number } }) {
    const realCoin = await getRealCoinName(c.args.coin);
    const assetIndex = await getAssetIndex(realCoin);
    const isPartialClose = c.args.size !== undefined;

    // Entry orders go first so none can fill mid-close. Stops stay until the position is closed.
    let cancelledOrders = isPartialClose
      ? 0
      : await cancelOpenOrders(realCoin, assetIndex, (o) => !o.reduceOnly);

    const state = await getInfo().clearinghouseState({ user: getWalletAddress() });
    const position = state.assetPositions.find(
      (p) => p.position.coin === realCoin,
    );

    if (!position || parseFloat(position.position.szi) === 0) {
      if (!isPartialClose) {
        await removeCoinState(realCoin);
        cancelledOrders += await cancelOpenOrders(realCoin, assetIndex);
      }
      return {
        status: "ok",
        coin: realCoin,
        cancelledOrders,
        message: "No open position to close",
      };
    }

    const posSize = parseFloat(position.position.szi);
    const isShort = posSize < 0;
    const absSize = Math.abs(posSize);
    const closeSize = isPartialClose ? c.args.size! : absSize;

    if (isPartialClose && closeSize > absSize) {
      return {
        status: "error",
        error: `Requested size ${closeSize} exceeds position size ${absSize}`,
      };
    }

    const midPrice = await getMidPrice(realCoin);
    const slippagePrice = marketSlippagePrice(midPrice, isShort);

    const result = await getExchange().order({
      orders: [
        {
          a: assetIndex,
          b: isShort,
          p: slippagePrice,
          s: closeSize.toString(),
          r: true,
          t: { limit: { tif: "FrontendMarket" } },
        },
      ],
      grouping: "na",
    });

    const status = result.response.data.statuses[0];

    if (typeof status === "object" && "filled" in status) {
      const isFullyClosed = parseFloat(status.filled.totalSz) >= absSize;
      if (!isPartialClose && isFullyClosed) {
        await removeCoinState(realCoin);
        cancelledOrders += await cancelOpenOrders(realCoin, assetIndex);
      }
      return {
        status: isPartialClose || !isFullyClosed ? "partially_closed" : "closed",
        coin: realCoin,
        closedSize: status.filled.totalSz,
        avgPrice: status.filled.avgPx,
        cancelledOrders,
      };
    }

    if (typeof status === "object" && "error" in status) {
      return { status: "error", error: status.error };
    }

    return { status: "unknown", raw: String(status) };
  },
};

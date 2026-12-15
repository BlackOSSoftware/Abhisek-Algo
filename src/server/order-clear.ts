import { asClearFlag } from "@/server/clear-flags";
import { store } from "@/server/db";
import { Mt5Adapter } from "@/server/mt5-adapter";

export async function clearMt5OrdersForSymbol({
  adapter,
  symbol,
  clearPendingOrders,
  closeLivePositions,
  eventType,
  side
}: {
  adapter: Mt5Adapter;
  symbol: string;
  clearPendingOrders: boolean;
  closeLivePositions: boolean;
  eventType: string;
  side?: "BUY" | "SELL";
}) {
  const clearPending = asClearFlag(clearPendingOrders);
  const closeLive = asClearFlag(closeLivePositions);
  if (!clearPending && !closeLive) {
    store.event(eventType, { symbol, clearPendingOrders: clearPending, closeLivePositions: closeLive, side: side ?? null, skipped: true });
    return;
  }

  const tick = await adapter.tick(symbol).catch(() => store.getTick());
  const broker = await adapter.clear(symbol, clearPending, closeLive, side);
  if (!broker.ok) throw new Error(broker.error ?? "Broker rejected clear request");
  clearLocalActiveOrders(symbol, tick?.last, clearPending, closeLive, side);
  store.event(eventType, {
    symbol,
    brokerOrderId: broker.brokerOrderId,
    clearPendingOrders: clearPending,
    closeLivePositions: closeLive,
    side: side ?? null,
    clearedPending: clearPending,
    clearedPositions: closeLive
  });
}

function clearLocalActiveOrders(
  symbol: string,
  marketPrice: number | undefined,
  clearPendingOrders: boolean,
  closeLivePositions: boolean,
  side?: "BUY" | "SELL"
) {
  const active = store
    .listPositions()
    .filter(
      (position) =>
        position.symbol === symbol &&
        (!side || position.side === side) &&
        ((clearPendingOrders && position.status === "PENDING") || (closeLivePositions && position.status === "OPEN"))
    );
  for (const position of active) {
    const closePrice = position.status === "OPEN" ? marketPrice ?? position.entryPrice : position.entryPrice;
    const pnl = position.status === "OPEN" ? (position.side === "BUY" ? closePrice - position.entryPrice : position.entryPrice - closePrice) * position.volume : 0;
    store.closePosition(position.id, closePrice, pnl);
    store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
  }
  // Drop any orphan locks left when tickets disappeared before local close.
  store.refreshOpenLevelReservations();
}

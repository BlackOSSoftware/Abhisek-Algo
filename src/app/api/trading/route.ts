import { NextResponse } from "next/server";
import { resolveSessionAdaptiveMarket } from "@/lib/adaptive-market";
import { asClearFlag } from "@/server/clear-flags";
import { store } from "@/server/db";
import { Mt5Adapter } from "@/server/mt5-adapter";
import { clearMt5OrdersForSymbol } from "@/server/order-clear";
import { createEntryStartGate } from "@/server/strategy-engine";

export const dynamic = "force-dynamic";

const adapter = new Mt5Adapter();

export async function POST(request: Request) {
  const body = (await request.json()) as { enabled?: boolean; action?: "close-all" };
  if (typeof body.enabled === "boolean") {
    if (body.enabled) {
      const config = store.getConfig();
      if (!config.stopLoss || config.stopLoss <= 0) {
        return NextResponse.json({ ok: false, error: "Stop loss is required before trading can start" }, { status: 400 });
      }
      if (String(process.env.LIVE_TRADING_ENABLED ?? "false").trim().toLowerCase() !== "true") {
        return NextResponse.json(
          {
            ok: false,
            error:
              "LIVE_TRADING_ENABLED must be true in .env before Enable. Copy .env.example to .env, set LIVE_TRADING_ENABLED=true, then restart server + worker."
          },
          { status: 400 }
        );
      }
      const settings = store.getSettings();
      const [tick, rawMarket] = await Promise.all([adapter.tick(config.symbol), adapter.dayRange(config.symbol)]);
      const { market } = resolveSessionAdaptiveMarket(rawMarket, store.getMarket(), tick, settings);
      store.setTick(tick);
      store.setMarket(market);
      store.setEntryGate(createEntryStartGate(config, market, tick));
      store.clearMt5UnhealthyPause();
      // Algo-off / reject leaves FAILED intents on a 60s cooldown; without this,
      // Disable→Enable looks "on" but the worker never re-queues the same legs.
      const clearedFailed = store.clearFailedIntents(config.symbol);
      const clearedStalePending = store.clearStalePendingIntents(config.symbol);
      if (clearedFailed > 0 || clearedStalePending > 0) {
        store.event("INTENTS_RESET_ON_ENABLE", {
          symbol: config.symbol,
          clearedFailed,
          clearedStalePending
        });
      }
      store.setEnabled(true);
    } else {
      const config = store.getConfig();
      const settings = store.getSettings();
      store.clearMt5UnhealthyPause();
      store.setEnabled(false);
      store.setEntryGate(null);
      store.clearFailedIntents(config.symbol);
      await clearMt5OrdersForSymbol({
        adapter,
        symbol: config.symbol,
        clearPendingOrders: asClearFlag(settings.disableClearPendingOrders),
        closeLivePositions: asClearFlag(settings.disableCloseLivePositions),
        eventType: "MT5_CLEARED_ON_DISABLE"
      });
    }
  }
  if (body.action === "close-all") {
    const config = store.getConfig();
    await clearMt5OrdersForSymbol({
      adapter,
      symbol: config.symbol,
      clearPendingOrders: true,
      closeLivePositions: true,
      eventType: "MANUAL_CLOSE_ALL_REQUESTED"
    });
    store.clearMt5UnhealthyPause();
    store.setEntryGate(null);
    store.setEnabled(false);
  }
  return NextResponse.json({ ok: true, enabled: store.getEnabled() });
}

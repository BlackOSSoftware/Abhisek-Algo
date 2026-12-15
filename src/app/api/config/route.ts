import { NextResponse } from "next/server";
import { configSchema } from "@/lib/validators";
import { asClearFlag } from "@/server/clear-flags";
import { store } from "@/server/db";
import { Mt5Adapter } from "@/server/mt5-adapter";
import { clearMt5OrdersForSymbol } from "@/server/order-clear";

export const dynamic = "force-dynamic";

const adapter = new Mt5Adapter();

export async function PUT(request: Request) {
  const body = await request.json();
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const previous = store.getConfig();
  if (previous.direction !== parsed.data.direction) {
    const settings = store.getSettings();
    const clearPending = asClearFlag(settings.directionSwitchClearPendingOrders);
    const closeLive = asClearFlag(settings.directionSwitchCloseLivePositions);
    store.setConfig(parsed.data);
    store.setEntryGate(null);
    try {
      await clearMt5OrdersForSymbol({
        adapter,
        symbol: previous.symbol,
        clearPendingOrders: clearPending,
        // Live opens must stay unless this exact setting is true.
        closeLivePositions: closeLive,
        eventType: "MT5_CLEARED_ON_DIRECTION_SWITCH"
      });
    } catch (error) {
      return NextResponse.json(
        {
          ok: false,
          config: parsed.data,
          error: error instanceof Error ? error.message : "Direction switched, but clearing MT5 orders failed."
        },
        { status: 502 }
      );
    }
    return NextResponse.json({
      ok: true,
      config: parsed.data,
      clearedPending: clearPending,
      clearedLive: closeLive,
      clearSkipped: !clearPending && !closeLive
    });
  }
  store.setConfig(parsed.data);
  store.setEntryGate(null);
  // Config edits refresh only the active-direction pendings. Opposite-side
  // leftovers kept after a direction switch (clear-pending OFF) must survive.
  const activeSide = parsed.data.direction === "sell" ? "SELL" : parsed.data.direction === "buy" ? "BUY" : undefined;
  await clearMt5OrdersForSymbol({
    adapter,
    symbol: previous.symbol,
    clearPendingOrders: true,
    closeLivePositions: false,
    side: activeSide,
    eventType: "PENDING_ORDERS_CLEARED_ON_CONFIG_SAVE"
  });
  return NextResponse.json({ ok: true, config: parsed.data });
}

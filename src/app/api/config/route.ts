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
    store.setConfig(parsed.data);
    store.setEntryGate(null);
    await clearMt5OrdersForSymbol({
      adapter,
      symbol: previous.symbol,
      clearPendingOrders: asClearFlag(settings.directionSwitchClearPendingOrders),
      // Live opens must stay unless this exact setting is true.
      closeLivePositions: asClearFlag(settings.directionSwitchCloseLivePositions),
      eventType: "MT5_CLEARED_ON_DIRECTION_SWITCH"
    });
    return NextResponse.json({ ok: true, config: parsed.data });
  }
  store.setConfig(parsed.data);
  store.setEntryGate(null);
  // Config edits refresh pendings only. Never wipe/close live positions here.
  await clearMt5OrdersForSymbol({
    adapter,
    symbol: previous.symbol,
    clearPendingOrders: true,
    closeLivePositions: false,
    eventType: "PENDING_ORDERS_CLEARED_ON_CONFIG_SAVE"
  });
  return NextResponse.json({ ok: true, config: parsed.data });
}

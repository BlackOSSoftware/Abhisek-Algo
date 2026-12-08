import { NextResponse } from "next/server";
import { secondsUntil, isPast, isTimeBetween, istDayBounds } from "@/lib/time";
import { store } from "@/server/db";
import { isEntrySideReady, recentBreakoutMessage, resolveAdaptiveMarket } from "@/lib/adaptive-market";

export const dynamic = "force-dynamic";

const serverStartedAt = Date.now();
const startupGraceMs = positiveMs(process.env.MT5_STARTUP_GRACE_SECONDS, 90_000);
const maxTickAgeMs = positiveMs(process.env.MAX_TICK_AGE_SECONDS, 10_000);
const maxBrokerAgeMs = positiveMs(process.env.MAX_BROKER_SNAPSHOT_AGE_SECONDS, 15_000);

export async function GET(request: Request) {
  const view = new URL(request.url).searchParams.get("view");
  const full = view !== "config" && view !== "settings";
  const config = store.getConfig();
  const tick = store.getTick();
  const tickUpdatedAt = store.getTickUpdatedAt();
  const enabled = store.getEnabled();
  const settings = store.getSettings();
  const storedMarket = store.getMarket();
  const market = storedMarket ? resolveAdaptiveMarket(storedMarket, settings) : null;
  const buyReady = isEntrySideReady(market, "BUY");
  const sellReady = isEntrySideReady(market, "SELL");
  const entryReady = config.direction === "both" ? buyReady || sellReady : config.direction === "buy" ? buyReady : sellReady;
  const now = new Date();
  const broker = store.getBrokerSnapshot();
  const health = getLiveHealth(tickUpdatedAt, broker?.updatedAt, broker?.error);
  const mt5Pause = store.getMt5UnhealthyPause();
  const disabledMessage = mt5Pause.active
    ? `Paused for MT5 issues (auto-resume when healthy): ${mt5Pause.message ?? "bridge unhealthy"}`
    : "Trading disabled";
  const todayStartIso = istDayBounds(now).start.toISOString();
  const todayTrades = full ? store.countTodayTrades(todayStartIso, config.symbol) : { buy: 0, sell: 0, total: 0 };
  const snapshot = {
    config,
    market,
    tick,
    positions: full ? store.listActivePositions() : [],
    account: store.getAccount(),
    entryGate: store.getEntryGate(),
    settings,
    brokerPositions: broker?.positions ?? [],
    brokerPendingOrders: broker?.pendingOrders ?? [],
    brokerError: broker?.error,
    brokerUpdatedAt: broker?.updatedAt,
    events: full ? store.recentEvents(10) : [],
    recentIntents: full ? store.recentIntents(10) : [],
    todayTrades,
    status: {
      enabled,
      connected: health.live,
      live: health.live,
      issue: health.issue,
      state: health.state,
      tickAgeSeconds: health.tickAgeSeconds,
      canEnter: health.live && entryReady && settings.tickExecutionEnabled && enabled && isTimeBetween(config.tradingStartTime, config.tradingEndTime, now) && !isPast(config.entryCutoffTime, now),
      forceExitCountdownSeconds: secondsUntil(config.forceExitTime, now),
      message: health.issue ?? (!enabled ? disabledMessage : !entryReady ? recentBreakoutMessage(market, config.direction === "sell" ? "SELL" : "BUY") : settings.tickExecutionEnabled ? "MT5 order sync enabled" : "MT5 order sync disabled")
    }
  };
  return NextResponse.json(snapshot, {
    headers: {
      "Cache-Control": "no-store, max-age=0"
    }
  });
}

function getLiveHealth(tickUpdatedAt: string | undefined, brokerUpdatedAt: string | undefined, brokerError: string | undefined) {
  const now = Date.now();
  const tickAgeMs = ageMs(tickUpdatedAt, now);
  const brokerAgeMs = ageMs(brokerUpdatedAt, now);
  const tickAgeSeconds = Number.isFinite(tickAgeMs) ? Math.max(0, Math.floor(tickAgeMs / 1000)) : undefined;

  if (!tickUpdatedAt && now - serverStartedAt < startupGraceMs) {
    return { live: false, state: "starting" as const, issue: "MT5 starting, waiting for first live price", tickAgeSeconds };
  }
  if (brokerError) return { live: false, state: "offline" as const, issue: `MT5 worker issue: ${brokerError}`, tickAgeSeconds };
  if (!Number.isFinite(tickAgeMs)) return { live: false, state: "offline" as const, issue: "No live MT5 price received yet", tickAgeSeconds };
  if (tickAgeMs > maxTickAgeMs) {
    return {
      live: false,
      state: "stale" as const,
      issue: `Live MT5 updates are delayed. The worker may be busy or disconnected. If updates do not resume, check the worker log and restart from Start Trader.cmd. Last live update was ${Math.floor(tickAgeMs / 1000)} seconds ago.`,
      tickAgeSeconds
    };
  }
  if (brokerUpdatedAt && Number.isFinite(brokerAgeMs) && brokerAgeMs > maxBrokerAgeMs) {
    return {
      live: false,
      state: "stale" as const,
      issue: `MT5 broker sync is delayed. If updates do not resume, check the worker log and restart from Start Trader.cmd. Last broker sync was ${Math.floor(brokerAgeMs / 1000)} seconds ago.`,
      tickAgeSeconds
    };
  }
  return { live: true, state: "connected" as const, issue: undefined, tickAgeSeconds };
}

function ageMs(value: string | undefined, now: number) {
  if (!value) return Number.NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? now - timestamp : Number.NaN;
}

function positiveMs(value: string | undefined, fallback: number) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallback;
}

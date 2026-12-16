import { brokerTakeProfit } from "@/lib/take-profit";
import "@/server/env";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { store } from "@/server/db";
import { withLock } from "@/server/locks";
import { Mt5Adapter } from "@/server/mt5-adapter";
import { matchesBrokerPending, matchesBrokerPosition } from "@/server/broker-matching";
import { rotateLogFiles } from "@/server/maintenance";
import { clearMt5OrdersForSymbol } from "@/server/order-clear";
import { shouldCancelPendingOnAdaptiveSync } from "@/server/pending-sync";
import { createEntryStartGate, evaluateStrategy, releaseRecoveredEntryLocks } from "@/server/strategy-engine";
import { isEntrySideReady, resolveSessionAdaptiveMarket } from "@/lib/adaptive-market";
import type { MarketState, Position, Side, StrategyConfig, Tick, TradeIntent } from "@/lib/types";
import type { Mt5BrokerPendingOrder, Mt5BrokerPosition } from "@/server/mt5-adapter";

const adapter = new Mt5Adapter();
const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 500);
const maintenanceIntervalMs = Number(process.env.MAINTENANCE_INTERVAL_MS ?? 300000);
let lastMaintenanceAt = 0;
let lastLiveUpdateAt = 0;
let browserOpen = true;
let browserCheckPending = false;
let lastBrowserCheckAt = 0;
let lastTickExecutionSkippedAt = 0;
let lastLiveTradingEnvWarningAt = 0;
let consecutiveWorkerFailures = 0;
const pauseAfterFailures = Math.max(1, Number(process.env.WORKER_PAUSE_AFTER_FAILURES ?? 5));
const browserRequired = process.env.TRADER_BROWSER_REQUIRED === "true";
const browserProfileDir = process.env.TRADER_BROWSER_PROFILE_DIR;
const browserGraceMs = Number(process.env.TRADER_BROWSER_GRACE_SECONDS ?? 180) * 1000;
const workerStartedAt = Date.now();
const launcherPid = Number(process.env.TRADER_LAUNCHER_PID);

async function loop() {
  if (shouldStopWithLauncher()) {
    stopWorker("Launcher or Chrome UI was closed. Stopping MT5 worker.");
    return;
  }

  const config = store.getConfig();
  const settings = store.getSettings();
  try {
    const live = await adapter.liveSnapshot(config.symbol);
    const { tick, account } = live;
    assertUsableTick(tick);
    const previousMarket = store.getMarket();
    const { market, resetTriggered } = resolveSessionAdaptiveMarket(live.market, previousMarket, tick, settings);
    const brokerPositions = live.positions;
    const brokerPendingOrders = live.pendingOrders;
    lastLiveUpdateAt = Date.now();
    store.setTick(tick);
    store.setAccount(account);
    store.setMarket(market);
    if (resetTriggered) {
      store.clearDailyRuntimeCache(config.symbol);
      store.event("ADAPTIVE_DAILY_RESET", {
        symbol: config.symbol,
        resetTime: market.resetTime,
        resetSession: market.resetSession,
        previousHigh: previousMarket?.adaptiveHigh,
        previousLow: previousMarket?.adaptiveLow,
        nextHigh: market.adaptiveHigh,
        nextLow: market.adaptiveLow
      });
    }
    store.setBrokerSnapshot({ positions: brokerPositions, pendingOrders: brokerPendingOrders });
    let activePositions = store.listActivePositions();
    promoteFilledPendingPositions(activePositions, brokerPositions);
    activePositions = store.listActivePositions();
    reconcileRemovedPendingOrders(activePositions, brokerPendingOrders);
    reconcileClosedBrokerPositions(activePositions, brokerPositions, tick.last);
    if (!store.getEnabled()) return;
    await reconcileOpenPositionProtection(config, store.listActivePositions(), brokerPositions);
    if (!settings.tickExecutionEnabled) {
      if (Date.now() - lastTickExecutionSkippedAt > 60000) {
        lastTickExecutionSkippedAt = Date.now();
        store.event("MT5_ORDER_SYNC_SKIPPED", { symbol: config.symbol });
      }
      return;
    }
    await syncPendingGridToMarket(config, market, tick, settings.adaptiveHighLowMode);
    let entryGate = store.getEntryGate();
    if (store.getEnabled() && !entryGate) {
      entryGate = createEntryStartGate(config, market, tick);
      store.setEntryGate(entryGate);
    }
    if (entryGate) {
      const releasedGate = releaseRecoveredEntryLocks(config, market, tick, entryGate);
      if (releasedGate && releasedGate.lockedLevels.length !== entryGate.lockedLevels.length) {
        entryGate = releasedGate;
        store.setEntryGate(entryGate);
      }
    }
    const strategyPositions = [...store.listActivePositions(), ...store.listPositions("CLOSED", 500)]
      .filter((position) => positionMatchesMode(position, settings.adaptiveHighLowMode));
    const result = evaluateStrategy({
      config,
      tick,
      market,
      positions: strategyPositions,
      account,
      enabled: store.getEnabled(),
      settings,
      entryGate
    });
    const liveTradingOk = isLiveTradingEnvEnabled();
    if (!liveTradingOk && result.intents.some((intent) => intent.action === "OPEN")) {
      warnLiveTradingEnvDisabled();
    }
    for (const intent of result.intents) {
      await refreshLiveDuringBatch(config.symbol);
      if (intent.action === "OPEN" && !liveTradingOk) continue;
      const stampedIntent = intent.action === "OPEN"
        ? { ...intent, idempotencyKey: `${settings.adaptiveHighLowMode}:${intent.idempotencyKey}`, strategyMode: settings.adaptiveHighLowMode }
        : intent;
      await executeIntent(stampedIntent, tick.last);
    }
    consecutiveWorkerFailures = 0;
    maybeResumeAfterMt5Recovery();
  } catch (error) {
    consecutiveWorkerFailures += 1;
    const message = error instanceof Error ? error.message : String(error);
    const broker = store.getBrokerSnapshot();
    store.setBrokerSnapshot({
      positions: broker.positions,
      pendingOrders: broker.pendingOrders,
      error: message
    });
    store.event("WORKER_ERROR", { message, consecutiveWorkerFailures, pauseAfterFailures });
    // Transient MT5/bridge blips must not kill the engine on the first failure.
    if (store.getEnabled() && consecutiveWorkerFailures >= pauseAfterFailures) {
      store.setMt5UnhealthyPause(message, consecutiveWorkerFailures);
      store.setEnabled(false);
      store.setEntryGate(null);
      store.event("TRADING_PAUSED_MT5_UNHEALTHY", { message, consecutiveWorkerFailures, pauseAfterFailures });
    }
  } finally {
    runMaintenance();
    if (!shouldStopWithLauncher()) {
      // Keep the worker alive while a failed bridge is being restarted.
      setTimeout(loop, intervalMs);
    } else {
      stopWorker("Launcher or Chrome UI was closed. Stopping MT5 worker.");
    }
  }
}

// Keep real broker data fresh while a large grid takes multiple requests to sync.
// This is not a heartbeat: failed reads still take the normal unhealthy path.
async function refreshLiveDuringBatch(symbol: string) {
  if (Date.now() - lastLiveUpdateAt < 1000) return;
  const live = await adapter.liveSnapshot(symbol);
  assertUsableTick(live.tick);
  store.setTick(live.tick);
  store.setAccount(live.account);
  store.setBrokerSnapshot({ positions: live.positions, pendingOrders: live.pendingOrders });
  lastLiveUpdateAt = Date.now();
}

async function syncPendingGridToMarket(config: StrategyConfig, market: MarketState, tick: Tick, currentMode: Position["strategyMode"]) {
  const pendingPositions = store
    .listPositions("PENDING")
    .filter(
      (position) =>
        position.symbol === config.symbol &&
        positionMatchesMode(position, currentMode) &&
        (config.direction === "both" || position.side.toLowerCase() === config.direction)
    );
  for (const position of pendingPositions) {
    await refreshLiveDuringBatch(config.symbol);
    if (!isEntrySideReady(market, position.side)) {
      if (!position.brokerOrderId) throw new Error("Cannot cancel blocked pending entry without broker ticket");
      const result = await adapter.cancelPendingTicket(position.symbol, position.brokerOrderId);
      if (!result.ok) throw new Error(result.error ?? "Could not cancel entry awaiting breakout");
      if (!result.skipped) {
        store.closePosition(position.id, position.entryPrice, 0);
        store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
        store.event("PENDING_ORDER_CANCELLED_AWAITING_BREAKOUT", { brokerOrderId: position.brokerOrderId, side: position.side });
      }
      continue;
    }
    const leg = config.legs[position.levelIndex - 1];
    const nextLevelPrice = levelPriceFor(config, position.side, position.levelIndex, market);
    const nextLot = leg?.lotSize ?? position.volume;
    const triggerPrice = position.side === "BUY" ? tick.ask : tick.bid;
    const shouldCancel = shouldCancelPendingOnAdaptiveSync({
      legEnabled: Boolean(leg?.enabled),
      side: position.side,
      currentLevelPrice: position.levelPrice,
      nextLevelPrice,
      triggerPrice
    });

    try {
      if (shouldCancel) {
        if (!position.brokerOrderId) throw new Error(`Cannot cancel pending order for leg ${position.levelIndex} without broker ticket`);
        // Ticket cancel only — never adapter.close(). close_order also market-closes a
        // matching live position, which races with fills and creates spread losses.
        const result = await adapter.cancelPendingTicket(position.symbol, position.brokerOrderId);
        if (!result.ok) throw new Error(result.error ?? `Could not cancel pending order for leg ${position.levelIndex}`);
        if (result.skipped) {
          store.event("PENDING_ORDER_CANCEL_SKIPPED_ALREADY_GONE", {
            symbol: position.symbol,
            side: position.side,
            levelIndex: position.levelIndex,
            brokerOrderId: position.brokerOrderId,
            reason: "Pending already filled or removed; leave for promote/reconcile"
          });
          continue;
        }
        store.closePosition(position.id, position.entryPrice, 0);
        store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
        store.event("PENDING_ORDER_CANCELLED_ON_ADAPTIVE_SYNC", {
          symbol: position.symbol,
          side: position.side,
          levelIndex: position.levelIndex,
          oldLevelPrice: position.levelPrice,
          nextLevelPrice,
          reason: !leg?.enabled
            ? "Leg disabled"
            : !Number.isFinite(nextLevelPrice) || nextLevelPrice <= 0
              ? "New adaptive level is <= 0"
              : "New adaptive level already reached"
        });
        continue;
      }

      if (Math.abs(nextLevelPrice - position.levelPrice) <= 1e-8 && Math.abs(nextLot - position.volume) <= 1e-8) continue;
      const result = await adapter.replacePending(
        position.symbol,
        position.side,
        position.levelIndex,
        position.levelPrice,
        nextLevelPrice,
        nextLot,
        config.stopLoss,
        brokerTakeProfit(config, position.levelIndex),
        position.strategyMode
      );
      if (!result.ok || !result.brokerOrderId) throw new Error(result.error ?? `Could not update pending order for leg ${position.levelIndex}`);
      store.updatePendingPosition(position.id, {
        levelPrice: result.price ?? nextLevelPrice,
        entryPrice: result.price ?? nextLevelPrice,
        volume: result.volume ?? nextLot,
        brokerOrderId: result.brokerOrderId
      });
      store.event("PENDING_ORDER_SYNCED_TO_ADAPTIVE_MARKET", {
        symbol: position.symbol,
        side: position.side,
        levelIndex: position.levelIndex,
        oldLevelPrice: position.levelPrice,
        newLevelPrice: result.price ?? nextLevelPrice,
        oldVolume: position.volume,
        newVolume: result.volume ?? nextLot
      });
    } catch (error) {
      store.event("PENDING_ORDER_ADAPTIVE_SYNC_FAILED", {
        symbol: position.symbol,
        side: position.side,
        levelIndex: position.levelIndex,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

function levelPriceFor(config: StrategyConfig, side: Side, levelIndex: number, market: MarketState) {
  const anchor = side === "BUY" ? market.adaptiveHigh : market.adaptiveLow;
  const distance = config.gridType === "percentage" ? (anchor * config.gridDistance) / 100 : config.gridDistance;
  return side === "BUY" ? anchor - levelIndex * distance : anchor + levelIndex * distance;
}

/** Close one tracked row without cancelling a same-level re-entry pending. */
async function closeTrackedPosition(position: Position) {
  if (position.status === "PENDING") {
    if (!position.brokerOrderId) throw new Error(`Cannot cancel pending leg ${position.levelIndex} without broker ticket`);
    return adapter.cancelPendingTicket(position.symbol, position.brokerOrderId);
  }
  return adapter.close(position.symbol, position.side, position.volume, position.levelIndex, position.levelPrice, position.strategyMode, {
    closePending: false,
    closePositions: true,
    brokerTicket: position.brokerOrderId
  });
}

function runMaintenance() {
  const nowMs = Date.now();
  if (nowMs - lastMaintenanceAt < maintenanceIntervalMs) return;
  lastMaintenanceAt = nowMs;
  try {
    store.maintenance();
    rotateLogFiles();
  } catch (error) {
    store.event("MAINTENANCE_ERROR", { message: error instanceof Error ? error.message : String(error) });
  }
}

function reconcileClosedBrokerPositions(activePositions: Position[], brokerPositions: Mt5BrokerPosition[], marketPrice: number) {
  for (const position of activePositions) {
    if (position.status !== "OPEN") continue;
    if (brokerPositions.some((broker) => matchesBrokerPosition(position, broker))) continue;
    const pnl = (position.side === "BUY" ? marketPrice - position.entryPrice : position.entryPrice - marketPrice) * position.volume;
    store.closePosition(position.id, marketPrice, pnl);
    store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
    store.event("BROKER_POSITION_RECONCILED_CLOSED", position);
  }
}

function promoteFilledPendingPositions(activePositions: Position[], brokerPositions: Mt5BrokerPosition[]) {
  for (const position of activePositions) {
    if (position.status !== "PENDING") continue;
    const brokerPosition = brokerPositions.find((broker) => matchesBrokerPosition(position, broker));
    if (!brokerPosition) continue;
    store.markPositionOpen(position.id, brokerPosition.entryPrice, brokerPosition.brokerOrderId);
    store.event("PENDING_ORDER_FILLED", { position, brokerPosition });
  }
}

async function reconcileOpenPositionProtection(
  config: StrategyConfig,
  activePositions: Position[],
  brokerPositions: Mt5BrokerPosition[]
) {
  for (const position of activePositions) {
    if (position.status !== "OPEN") continue;
    // Do not push the active-direction SL onto leftover opposite-side opens.
    if (config.direction === "buy" && position.side !== "BUY") continue;
    if (config.direction === "sell" && position.side !== "SELL") continue;
    const brokerPosition = brokerPositions.find((broker) => matchesBrokerPosition(position, broker));
    if (!brokerPosition) continue;
    await refreshLiveDuringBatch(config.symbol);
    try {
      const result = await adapter.updatePositionProtection(
        position.symbol,
        position.side,
        position.levelIndex,
        brokerPosition.entryPrice,
        config.stopLoss,
        brokerTakeProfit(config, position.levelIndex),
        brokerPosition.brokerOrderId,
        position.strategyMode
      );
      if (result.ok && !result.skipped) {
        store.event("POSITION_PROTECTION_SYNCED", {
          brokerOrderId: brokerPosition.brokerOrderId,
          side: position.side,
          entryPrice: brokerPosition.entryPrice,
          stopLoss: config.stopLoss,
          takeProfitPoints: brokerTakeProfit(config, position.levelIndex)
        });
      }
    } catch (error) {
      store.event("POSITION_PROTECTION_SYNC_FAILED", {
        brokerOrderId: brokerPosition.brokerOrderId,
        side: position.side,
        entryPrice: brokerPosition.entryPrice,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

function reconcileRemovedPendingOrders(activePositions: Position[], brokerPendingOrders: Mt5BrokerPendingOrder[]) {
  for (const position of activePositions) {
    if (position.status !== "PENDING") continue;
    if (brokerPendingOrders.some((order) => matchesBrokerPending(position, order))) {
      continue;
    }
    store.closePosition(position.id, position.entryPrice, 0);
    store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
    store.event("PENDING_ORDER_RECONCILED_REMOVED", position);
  }
}

async function executeIntent(intent: TradeIntent, marketPrice: number) {
  await withLock(`intent:${intent.idempotencyKey}`, 5000, async () => {
    const config = store.getConfig();
    const settings = store.getSettings();
    if (intent.action === "OPEN" && intent.strategyMode && settings.adaptiveHighLowMode !== intent.strategyMode) {
      store.event("ORDER_OPEN_SKIPPED_MODE_CHANGED", {
        ...intent,
        currentMode: settings.adaptiveHighLowMode,
        reason: "Strategy mode changed before order execution"
      });
      return;
    }
    const created = store.createIntent(intent);
    if (!created) return;
    let reservedOpenLevel = false;
    let brokerAcceptedOpen = false;
    try {
      if (intent.action === "OPEN") {
        reservedOpenLevel = store.reserveOpenLevel(intent.symbol, intent.side!, intent.levelIndex!, intent.levelPrice!, intent.strategyMode ?? settings.adaptiveHighLowMode);
        if (!reservedOpenLevel) {
          store.completeIntent(intent.idempotencyKey);
          store.event("ORDER_OPEN_SKIPPED", { ...intent, reason: "Level already open or reserved" });
          return;
        }
        const result = await adapter.open(
          intent.symbol,
          intent.side!,
          intent.volume!,
          intent.levelIndex,
          intent.levelPrice!,
          config.stopLoss,
          brokerTakeProfit(config, intent.levelIndex),
          intent.pendingOrderType,
          intent.strategyMode ?? settings.adaptiveHighLowMode
        );
        if (!result.ok) throw new Error(result.error ?? "Broker rejected open order");
        if (result.skipped && !result.brokerOrderId) {
          store.releaseOpenLevel(intent.symbol, intent.side!, intent.levelIndex!, intent.levelPrice, intent.strategyMode ?? settings.adaptiveHighLowMode);
          store.completeIntent(intent.idempotencyKey);
          store.event("ORDER_OPEN_SKIPPED", { ...intent, reason: result.reason ?? "Broker skipped open order" });
          return;
        }
        brokerAcceptedOpen = true;
        const position: Position = {
          id: randomUUID(),
          symbol: intent.symbol,
          side: intent.side!,
          levelIndex: intent.levelIndex!,
          levelPrice: intent.levelPrice!,
          entryPrice: result.price ?? marketPrice,
          volume: intent.volume!,
          status: result.pending ? "PENDING" : "OPEN",
          openedAt: new Date().toISOString(),
          brokerOrderId: result.brokerOrderId,
          reEntryCount: intent.reEntryCount ?? 0,
          strategyMode: intent.strategyMode ?? settings.adaptiveHighLowMode
        };
        store.insertOpenPosition(position);
        store.completeIntent(intent.idempotencyKey, result.brokerOrderId);
        store.event("ORDER_OPENED", position);
      }
      if (intent.action === "CLOSE") {
        const position = store
          .listPositions()
          .find(
            (p) =>
              (p.status === "OPEN" || p.status === "PENDING") &&
              p.side === intent.side &&
              p.levelIndex === intent.levelIndex &&
              positionMatchesMode(p, intent.strategyMode ?? settings.adaptiveHighLowMode) &&
              intent.levelPrice !== undefined &&
              priceClose(p.levelPrice, intent.levelPrice)
          );
        const result = position
          ? await closeTrackedPosition(position)
          : await adapter.close(intent.symbol, intent.side, intent.volume, intent.levelIndex, intent.levelPrice, intent.strategyMode ?? settings.adaptiveHighLowMode, {
              closePending: false,
              closePositions: true
            });
        if (!result.ok) throw new Error(result.error ?? "Broker rejected close order");
        if (position) {
          const pnl = (position.side === "BUY" ? marketPrice - position.entryPrice : position.entryPrice - marketPrice) * position.volume;
          store.closePosition(position.id, marketPrice, pnl);
          store.releaseOpenLevel(position.symbol, position.side, position.levelIndex, position.levelPrice, position.strategyMode);
        }
        store.completeIntent(intent.idempotencyKey, result.brokerOrderId);
        store.event("ORDER_CLOSED", intent);
      }
      if (intent.action === "CLOSE_ALL") {
        // One bridge clear: cancel all strategy pendings and close all live positions together.
        await clearMt5OrdersForSymbol({
          adapter,
          symbol: intent.symbol,
          clearPendingOrders: true,
          closeLivePositions: true,
          eventType: "STRATEGY_CLEAR_ALL"
        });
        store.completeIntent(intent.idempotencyKey);
        store.event("ALL_CLOSED", intent);
      }
      if (intent.action === "DISABLE_DAY") {
        store.clearMt5UnhealthyPause();
        store.setEnabled(false);
        store.setEntryGate(null);
        store.completeIntent(intent.idempotencyKey);
        store.event("TRADING_DISABLED_FOR_DAY", intent);
      }
    } catch (error) {
      if (reservedOpenLevel && !brokerAcceptedOpen) {
        store.releaseOpenLevel(intent.symbol, intent.side!, intent.levelIndex!, intent.levelPrice, intent.strategyMode ?? settings.adaptiveHighLowMode);
      }
      store.failIntent(intent.idempotencyKey, error instanceof Error ? error.message : String(error));
    }
  });
}

function priceClose(left: number, right: number) {
  return Math.abs(left - right) <= 0.05;
}

function positionMatchesMode(position: Position, currentMode: Position["strategyMode"]) {
  return !position.strategyMode || position.strategyMode === currentMode;
}

function assertUsableTick(tick: Tick) {
  if (!Number.isFinite(tick.bid) || !Number.isFinite(tick.ask) || !Number.isFinite(tick.last)) {
    throw new Error("MT5 returned an invalid quote");
  }
  if (tick.bid <= 0 || tick.ask <= 0 || tick.last <= 0) {
    throw new Error("MT5 returned an empty quote");
  }
}

function isLiveTradingEnvEnabled() {
  return String(process.env.LIVE_TRADING_ENABLED ?? "false").trim().toLowerCase() === "true";
}

function warnLiveTradingEnvDisabled() {
  if (Date.now() - lastLiveTradingEnvWarningAt < 60_000) return;
  lastLiveTradingEnvWarningAt = Date.now();
  const message =
    "LIVE_TRADING_ENABLED is not true. Create/update .env with LIVE_TRADING_ENABLED=true and restart worker/server before broker orders can be sent.";
  store.event("LIVE_TRADING_ENV_DISABLED", { message });
  const broker = store.getBrokerSnapshot();
  store.setBrokerSnapshot({
    positions: broker.positions,
    pendingOrders: broker.pendingOrders,
    error: message
  });
}

function maybeResumeAfterMt5Recovery() {
  const pause = store.getMt5UnhealthyPause();
  if (!pause.active || store.getEnabled()) {
    if (pause.active && store.getEnabled()) store.clearMt5UnhealthyPause();
    return;
  }
  // Only auto-resume pauses caused by MT5/bridge unhealthy — never daily TP / manual Off.
  const config = store.getConfig();
  store.clearFailedIntents(config.symbol);
  store.clearStalePendingIntents(config.symbol);
  store.clearMt5UnhealthyPause();
  store.setEnabled(true);
  store.event("TRADING_RESUMED_MT5_HEALTHY", {
    message: pause.message,
    pausedAt: pause.at,
    failures: pause.failures
  });
}

function shouldStopWithLauncher() {
  if (!browserRequired) return false;
  if (Number.isFinite(launcherPid) && launcherPid > 0 && !processExists(launcherPid)) return true;
  if (!browserProfileDir) return false;
  if (Date.now() - workerStartedAt < browserGraceMs) return false;
  return !browserWindowOpen(browserProfileDir);
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function browserWindowOpen(profileDir: string) {
  if (process.platform !== "win32") return true;
  const script = `
$escapedProfile = [regex]::Escape('${profileDir.replace(/'/g, "''")}')
$browserProcesses = @(Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -eq "chrome.exe" -or $_.Name -eq "msedge.exe") -and
  $_.CommandLine -match $escapedProfile
})
if ($browserProcesses.Count -eq 0) {
  Write-Output "closed"
  exit 0
}
foreach ($browserProcessInfo in $browserProcesses) {
  $process = Get-Process -Id $browserProcessInfo.ProcessId -ErrorAction SilentlyContinue
  if ($process -and $process.MainWindowHandle -ne 0) {
    Write-Output "open"
    exit 0
  }
}
# Process still alive for this profile even if MainWindowHandle is briefly 0.
Write-Output "open"
`;
  if (!browserCheckPending && Date.now() - lastBrowserCheckAt >= 10000) {
    browserCheckPending = true;
    lastBrowserCheckAt = Date.now();
    execFile("powershell.exe", ["-NoProfile", "-Command", script],
      { encoding: "utf8", windowsHide: true, timeout: 5000 }, (error, stdout) => {
        browserCheckPending = false;
        // A slow/failed WMI query is not evidence that the browser was closed.
        if (!error) browserOpen = stdout.trim() === "open";
      });
  }
  return browserOpen;
}

function stopWorker(message: string) {
  try {
    store.clearMt5UnhealthyPause();
    if (store.getEnabled()) {
      store.setEnabled(false);
      store.setEntryGate(null);
    }
    const broker = store.getBrokerSnapshot();
    store.setBrokerSnapshot({
      positions: broker.positions,
      pendingOrders: broker.pendingOrders,
      error: message
    });
    store.event("WORKER_STOPPED_WITH_LAUNCHER", { message });
  } finally {
    process.exit(0);
  }
}

loop();

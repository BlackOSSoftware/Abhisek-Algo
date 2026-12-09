import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig } from "@/lib/default-config";
import { defaultSettings } from "@/lib/default-settings";
import { resolveSessionAdaptiveMarket } from "@/lib/adaptive-market";
import type { MarketState, Position, Side, StrategyConfig, Tick } from "@/lib/types";
import { createEntryStartGate, evaluateStrategy, releaseRecoveredEntryLocks } from "@/server/strategy-engine";

const now = new Date("2026-06-15T06:00:00.000Z");
const account = { balance: 100000, equity: 100000, floatingPnl: 0, dailyRealizedPnl: 0 };

test("BUY start-locked levels unlock one at a time during upward recovery", () => {
  const config = testConfig("buy");
  const market = testMarket();
  const gate = createEntryStartGate(config, market, tickAt(96.5));

  assert.deepEqual(gate?.lockedLevels, [
    { side: "BUY", levelIndex: 1 },
    { side: "BUY", levelIndex: 2 },
    { side: "BUY", levelIndex: 3 }
  ]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(96.9)), []);
  assert.deepEqual(openLevels(config, market, gate, tickAt(97.1)), [3]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(98.1), [pending("BUY", 3, 97)]), [2]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(99.1), [pending("BUY", 2, 98), pending("BUY", 3, 97)]), [1]);
});

test("SELL start-locked levels unlock one at a time during downward recovery", () => {
  const config = testConfig("sell");
  const market = testMarket();
  const gate = createEntryStartGate(config, market, tickAt(103.5));

  assert.deepEqual(gate?.lockedLevels, [
    { side: "SELL", levelIndex: 1 },
    { side: "SELL", levelIndex: 2 },
    { side: "SELL", levelIndex: 3 }
  ]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(103.1)), []);
  assert.deepEqual(openLevels(config, market, gate, tickAt(102.9)), [3]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(101.9), [pending("SELL", 3, 103)]), [2]);
  assert.deepEqual(openLevels(config, market, gate, tickAt(100.9), [pending("SELL", 2, 102), pending("SELL", 3, 103)]), [1]);
});

test("recovered locks stay released after price moves back", () => {
  const config = testConfig("buy");
  const market = testMarket();
  const gate = createEntryStartGate(config, market, tickAt(96.5));
  const released = releaseRecoveredEntryLocks(config, market, tickAt(99.1), gate);

  assert.deepEqual(released?.lockedLevels, []);
  assert.deepEqual(openLevels(config, market, released, tickAt(98.5), [pending("BUY", 3, 97)]), [2]);
});

test("open position from old grid distance does not block same level on new grid price", () => {
  const config = testConfig("buy");
  const market = testMarket();
  const oldGridPosition = pending("BUY", 1, 99);
  oldGridPosition.status = "OPEN";

  config.gridDistance = 2;
  config.maxLegs = 1;
  config.legs = config.legs.slice(0, 1);

  assert.deepEqual(openLevels(config, market, null, tickAt(98.5), [oldGridPosition]), [1]);
});

test("open position at the same new grid price blocks duplicate level", () => {
  const config = testConfig("buy");
  const market = testMarket();
  const openPosition = pending("BUY", 1, 98);
  openPosition.status = "OPEN";

  config.gridDistance = 2;
  config.maxLegs = 1;
  config.legs = config.legs.slice(0, 1);

  assert.deepEqual(openLevels(config, market, null, tickAt(98.5), [openPosition]), []);
});

test("same price active order from a different old level blocks duplicate entry", () => {
  const config = testConfig("buy");
  const market = testMarket();
  const oldLevelPosition = pending("BUY", 2, 99);
  oldLevelPosition.status = "OPEN";

  config.maxLegs = 1;
  config.legs = config.legs.slice(0, 1);

  assert.deepEqual(openLevels(config, market, null, tickAt(99.5), [oldLevelPosition]), []);
});

test("adaptive high low continues inside the same 2:30 AM reset session", () => {
  const previous: MarketState = { adaptiveHigh: 110, adaptiveLow: 95, day: "2026-06-15", resetSession: "2026-06-15", resetTime: "02:30" };
  const rawMarket: MarketState = { adaptiveHigh: 112, adaptiveLow: 94, day: "2026-06-15" };
  const result = resolveSessionAdaptiveMarket(rawMarket, previous, tickAt(111), defaultSettings, new Date("2026-06-15T20:00:00.000Z"));

  assert.equal(result.resetTriggered, false);
  assert.equal(result.market.adaptiveHigh, 112);
  assert.equal(result.market.adaptiveLow, 94);
  assert.equal(result.market.day, "2026-06-15");
});

test("adaptive high low resets after the 2:30 AM reset session changes", () => {
  const previous: MarketState = { adaptiveHigh: 140, adaptiveLow: 90, day: "2026-06-15", resetSession: "2026-06-15", resetTime: "02:30" };
  const rawMarket: MarketState = { adaptiveHigh: 108, adaptiveLow: 96, day: "2026-06-16" };
  const result = resolveSessionAdaptiveMarket(rawMarket, previous, tickAt(101), defaultSettings, new Date("2026-06-15T21:05:00.000Z"));

  assert.equal(result.resetTriggered, true);
  assert.equal(result.market.adaptiveHigh, 108);
  assert.equal(result.market.adaptiveLow, 96);
  assert.equal(result.market.day, "2026-06-16");
});

test("adaptive high low uses broker D1 range instead of only current price", () => {
  const rawMarket: MarketState = { adaptiveHigh: 112, adaptiveLow: 96, day: "2026-06-15" };
  const result = resolveSessionAdaptiveMarket(rawMarket, null, tickAt(101), defaultSettings, new Date("2026-06-15T20:00:00.000Z"));

  assert.equal(result.resetTriggered, false);
  assert.equal(result.market.adaptiveHigh, 112);
  assert.equal(result.market.adaptiveLow, 96);
});

function openLevels(
  config: StrategyConfig,
  market: MarketState,
  entryGate: ReturnType<typeof createEntryStartGate>,
  tick: Tick,
  positions: Position[] = []
) {
  return evaluateStrategy({ config, market, entryGate, tick, positions, account, enabled: true, now }).intents
    .filter((intent) => intent.action === "OPEN")
    .map((intent) => intent.levelIndex);
}

function testConfig(direction: "buy" | "sell"): StrategyConfig {
  return {
    ...defaultConfig,
    direction,
    gridDistance: 1,
    maxLegs: 3,
    legs: Array.from({ length: 3 }, () => ({ enabled: true, lotSize: 0.01 })),
    stopLoss: direction === "buy" ? 90 : 110,
    enableSpreadFilter: false
  };
}

function testMarket(): MarketState {
  return { adaptiveHigh: 100, adaptiveLow: 100, day: "2026-06-15" };
}

function tickAt(price: number): Tick {
  return { symbol: "GOLD.i#", bid: price, ask: price, last: price, time: now.toISOString() };
}

function pending(side: Side, levelIndex: number, levelPrice: number): Position {
  return {
    id: `${side}-${levelIndex}`,
    symbol: "GOLD.i#",
    side,
    levelIndex,
    levelPrice,
    entryPrice: levelPrice,
    volume: 0.01,
    status: "PENDING",
    openedAt: now.toISOString(),
    reEntryCount: 0
  };
}

for (const side of ["BUY", "SELL"] as const) {
  test(`${side} percentage TP uses each filled entry price`, () => {
    const config = {
      ...testConfig(side === "BUY" ? "buy" : "sell"),
      takeProfitType: "percentage" as const,
      individualTakeProfit: 2,
      // Keep hard SL away from the TP probe prices so CLOSE_ALL does not mask leg TP.
      stopLoss: side === "BUY" ? 1 : 10000
    };
    const position = { ...pending(side, 1, 99), status: "OPEN" as const, entryPrice: 200 };
    const closes = (price: number) => evaluateStrategy({ config, market: testMarket(), tick: tickAt(price), positions: [position], account, enabled: true, now }).intents.some(i => i.action === "CLOSE");
    assert.equal(closes(side === "BUY" ? 203 : 197), false);
    assert.equal(closes(side === "BUY" ? 204 : 196), true);
  });
}

test("hard stop loss ignores opposite-side leftovers after direction switch", () => {
  const config = { ...testConfig("buy"), stopLoss: 90, enableSpreadFilter: false };
  const leftoverSell = { ...pending("SELL", 1, 105), status: "OPEN" as const, entryPrice: 105 };
  const result = evaluateStrategy({
    config,
    market: testMarket(),
    tick: tickAt(100),
    positions: [leftoverSell],
    account,
    enabled: true,
    now
  });
  assert.equal(result.intents.some((intent) => intent.action === "CLOSE_ALL" && intent.reason === "Stop loss reached"), false);
});

test("hard stop loss still closes matching-side opens", () => {
  const config = { ...testConfig("buy"), stopLoss: 101, enableSpreadFilter: false };
  const openBuy = { ...pending("BUY", 1, 110), status: "OPEN" as const, entryPrice: 110 };
  const result = evaluateStrategy({
    config,
    market: testMarket(),
    tick: tickAt(100),
    positions: [openBuy],
    account,
    enabled: true,
    now
  });
  assert.equal(result.intents.some((intent) => intent.action === "CLOSE_ALL" && intent.reason === "Stop loss reached"), true);
});

test("daily take profit clears basket and locks the day without per-leg closes", () => {
  const config = { ...testConfig("sell"), dailyTakeProfit: 50, individualTakeProfit: 5, enableSpreadFilter: false };
  const position = { ...pending("SELL", 1, 105), status: "OPEN" as const, entryPrice: 105 };
  const result = evaluateStrategy({
    config,
    market: testMarket(),
    tick: tickAt(100),
    positions: [position],
    account: { ...account, floatingPnl: 52, dailyRealizedPnl: 0 },
    enabled: true,
    now
  });
  assert.equal(result.intents.some((intent) => intent.action === "CLOSE_ALL" && intent.reason === "Daily take profit reached"), true);
  assert.equal(result.intents.some((intent) => intent.action === "DISABLE_DAY"), true);
  assert.equal(result.intents.some((intent) => intent.action === "CLOSE"), false);
  assert.equal(result.intents.some((intent) => intent.action === "OPEN"), false);
});

test("daily take profit stays idle below target", () => {
  const config = { ...testConfig("sell"), dailyTakeProfit: 50, enableSpreadFilter: false };
  const result = evaluateStrategy({
    config,
    market: testMarket(),
    tick: tickAt(100),
    positions: [],
    account: { ...account, floatingPnl: 20, dailyRealizedPnl: 10 },
    enabled: true,
    now
  });
  assert.equal(result.intents.some((intent) => intent.reason === "Daily take profit reached"), false);
  assert.equal(result.intents.some((intent) => intent.action === "DISABLE_DAY"), false);
});

test("BUY grid skips legs at or below 0 and still opens valid legs", () => {
  const config = {
    ...testConfig("buy"),
    gridDistance: 40,
    maxLegs: 5,
    stopLoss: 0,
    legs: Array.from({ length: 5 }, (_, index) => ({ level: index + 1, enabled: true, lotSize: 0.01 }))
  };
  const market = testMarket(); // adaptiveHigh = 100
  // Leg 1 = 60, Leg 2 = 20, Leg 3 = -20 (skip), Leg 4 = -60 (skip), Leg 5 = -100 (skip)
  assert.deepEqual(openLevels(config, market, null, tickAt(99)), [1, 2]);
});

test("grid skips legs at or beyond hard stop loss", () => {
  const config = {
    ...testConfig("buy"),
    gridDistance: 10,
    maxLegs: 5,
    stopLoss: 75,
    legs: Array.from({ length: 5 }, (_, index) => ({ level: index + 1, enabled: true, lotSize: 0.01 }))
  };
  const market = testMarket(); // adaptiveHigh = 100
  // Leg 1 = 90, Leg 2 = 80, Leg 3 = 70 (<= SL 75, skip)
  assert.deepEqual(openLevels(config, market, null, tickAt(99)), [1, 2]);
});

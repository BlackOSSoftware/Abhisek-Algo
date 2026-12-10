import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig } from "@/lib/default-config";
import { brokerTakeProfit, takeProfitDistance } from "@/lib/take-profit";
import { configSchema } from "@/lib/validators";
import type { MarketState, Position, Side, StrategyConfig, Tick } from "@/lib/types";
import { evaluateStrategy } from "@/server/strategy-engine";

const now = new Date("2026-06-15T06:00:00.000Z");
const account = { balance: 100000, equity: 100000, floatingPnl: 0, dailyRealizedPnl: 0 };

function baseConfig(overrides: Partial<StrategyConfig> = {}): StrategyConfig {
  return {
    ...defaultConfig,
    direction: "buy",
    gridType: "points",
    gridDistance: 1,
    maxLegs: 3,
    legs: [
      { enabled: true, lotSize: 0.01 },
      { enabled: true, lotSize: 0.01 },
      { enabled: true, lotSize: 0.01 }
    ],
    takeProfitType: "points",
    individualTakeProfit: 5,
    stopLoss: 50,
    enableSpreadFilter: false,
    enableCooldown: false,
    enableReEntry: false,
    maxReEntriesPerLevel: 0,
    tradingStartTime: "00:00",
    tradingEndTime: "23:59",
    entryCutoffTime: "23:59",
    dailyTakeProfit: 0,
    basketTakeProfit: 0,
    basketStopLoss: 0,
    dailyDrawdown: 0,
    ...overrides
  } as StrategyConfig;
}

function market(adaptiveHigh = 100, adaptiveLow = 100): MarketState {
  return { adaptiveHigh, adaptiveLow, day: "2026-06-15" };
}

function tick(price: number): Tick {
  return { symbol: "GOLD.i#", bid: price, ask: price, last: price, time: now.toISOString() };
}

function openPos(side: Side, levelIndex: number, entryPrice: number, volume = 0.01): Position {
  return {
    id: `${side}-${levelIndex}-open`,
    symbol: "GOLD.i#",
    side,
    levelIndex,
    levelPrice: entryPrice,
    entryPrice,
    volume,
    status: "OPEN",
    openedAt: now.toISOString(),
    reEntryCount: 0,
    strategyMode: "auto"
  } as Position;
}

function closeLevels(config: StrategyConfig, price: number, positions: Position[]) {
  return evaluateStrategy({
    config,
    market: market(),
    tick: tick(price),
    positions,
    account,
    enabled: true,
    now
  })
    .intents.filter((intent) => intent.action === "CLOSE")
    .map((intent) => intent.levelIndex);
}

function openIntents(config: StrategyConfig, price: number, positions: Position[] = []) {
  return evaluateStrategy({
    config,
    market: market(),
    tick: tick(price),
    positions,
    account,
    enabled: true,
    now
  })
    .intents.filter((intent) => intent.action === "OPEN");
}

// ---------- 1. Per-leg TP in POINTS (BUY) ----------

test("BUY: leg 1 custom TP 15 closes only at entry+15, leg 2 global 5 closes at entry+5", () => {
  const config = baseConfig({ legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01, takeProfit: null },
    { enabled: true, lotSize: 0.01 }
  ] });
  const positions = [openPos("BUY", 1, 99), openPos("BUY", 2, 98)];

  // leg 2 TP = 98+5 = 103 ; leg 1 TP = 99+15 = 114
  assert.deepEqual(closeLevels(config, 102.9, positions), []);
  assert.deepEqual(closeLevels(config, 103, positions), [2]);
  assert.deepEqual(closeLevels(config, 113.9, positions), [2]);
  assert.deepEqual(closeLevels(config, 114, positions), [1, 2]);
});

test("BUY: leg TP does not change entry levels (grid stays the same)", () => {
  const plain = openIntents(baseConfig(), 99.5).map((i) => i.levelIndex);
  const custom = openIntents(baseConfig({ legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01, takeProfit: 2 },
    { enabled: true, lotSize: 0.01, takeProfit: 30 }
  ] }), 99.5).map((i) => i.levelIndex);
  assert.deepEqual(custom, plain);
  assert.deepEqual(plain, [1, 2, 3]);
});

// ---------- 2. Per-leg TP in POINTS (SELL) ----------

test("SELL: leg 1 custom TP 15 closes at entry-15, leg 2 global 5 closes at entry-5", () => {
  const config = baseConfig({ direction: "sell", stopLoss: 200, legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01 },
    { enabled: true, lotSize: 0.01 }
  ] });
  const positions = [openPos("SELL", 1, 101), openPos("SELL", 2, 102)];

  // leg 2 TP = 102-5 = 97 ; leg 1 TP = 101-15 = 86
  assert.deepEqual(closeLevels(config, 97.1, positions), []);
  assert.deepEqual(closeLevels(config, 97, positions), [2]);
  assert.deepEqual(closeLevels(config, 86, positions), [1, 2]);
});

// ---------- 3. Per-leg TP in PERCENTAGE ----------

test("percentage mode: leg TP 2% vs global 1% use each leg's own entry", () => {
  const config = baseConfig({ gridType: "percentage", takeProfitType: "percentage", individualTakeProfit: 1, legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 2 },
    { enabled: true, lotSize: 0.01, takeProfit: null },
    { enabled: true, lotSize: 0.01 }
  ] });
  // entry 100: leg1 2% = 2 -> TP 102 ; entry 98: leg2 global 1% = 0.98 -> TP 98.98
  const positions = [openPos("BUY", 1, 100), openPos("BUY", 2, 98)];
  assert.deepEqual(closeLevels(config, 101.9, positions), [2]);
  assert.deepEqual(closeLevels(config, 102, positions), [1, 2]);
});

// ---------- 4. Fallbacks ----------

test("legs with null / undefined / 0 / negative TP fall back to global", () => {
  const global = takeProfitDistance(baseConfig(), 100);
  for (const value of [null, undefined, 0, -3]) {
    const config = baseConfig({ legs: [
      { enabled: true, lotSize: 0.01, takeProfit: value as number | null | undefined },
      { enabled: true, lotSize: 0.01 },
      { enabled: true, lotSize: 0.01 }
    ] });
    assert.equal(takeProfitDistance(config, 100, 1), global, `value=${String(value)}`);
    assert.equal(brokerTakeProfit(config, 1), 5, `broker value=${String(value)}`);
  }
});

test("leg index beyond legs array uses global TP (no crash)", () => {
  const config = baseConfig({ legs: [{ enabled: true, lotSize: 0.01, takeProfit: 15 }] });
  assert.equal(takeProfitDistance(config, 100, 9), 5);
  assert.equal(brokerTakeProfit(config, 9), 5);
  assert.equal(takeProfitDistance(config, 100), 5);
});

test("changing global TP does not change a leg that has its own TP", () => {
  const config = baseConfig({ individualTakeProfit: 8, legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01 },
    { enabled: true, lotSize: 0.01 }
  ] });
  assert.equal(takeProfitDistance(config, 100, 1), 15);
  assert.equal(takeProfitDistance(config, 100, 2), 8);
});

// ---------- 5. Broker string format ----------

test("brokerTakeProfit keeps unit per leg (points number, percentage string)", () => {
  const pts = baseConfig({ legs: [{ enabled: true, lotSize: 0.01, takeProfit: 15 }, { enabled: true, lotSize: 0.01 }] });
  assert.equal(brokerTakeProfit(pts, 1), 15);
  assert.equal(brokerTakeProfit(pts, 2), 5);
  const pct = baseConfig({ takeProfitType: "percentage", individualTakeProfit: 1, legs: [{ enabled: true, lotSize: 0.01, takeProfit: 2.5 }] });
  assert.equal(brokerTakeProfit(pct, 1), "2.5%");
  assert.equal(brokerTakeProfit(pct, 5), "1%");
});

// ---------- 6. Enable / disable and lot per leg ----------

test("disabled leg never opens even with a custom TP", () => {
  const config = baseConfig({ legs: [
    { enabled: false, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01 },
    { enabled: true, lotSize: 0.01 }
  ] });
  const levels = openIntents(config, 99.5).map((i) => i.levelIndex);
  assert.ok(!levels.includes(1), `levels=${levels.join(",")}`);
});

test("each leg opens with its own lot size", () => {
  const config = baseConfig({ legs: [
    { enabled: true, lotSize: 0.05, takeProfit: 15 },
    { enabled: true, lotSize: 0.02 },
    { enabled: true, lotSize: 0.03 }
  ] });
  const intents = openIntents(config, 99.5);
  const volumes = Object.fromEntries(intents.map((i) => [i.levelIndex, i.volume]));
  assert.equal(volumes[1], 0.05);
  assert.equal(volumes[2], 0.02);
  assert.equal(volumes[3], 0.03);
});

test("open leg TP is not affected by a different leg's close (no cross-leg leak)", () => {
  const config = baseConfig({ legs: [
    { enabled: true, lotSize: 0.01, takeProfit: 15 },
    { enabled: true, lotSize: 0.01, takeProfit: 1 },
    { enabled: true, lotSize: 0.01 }
  ] });
  // leg 2 closes at 98+1 = 99 ; leg 1 must NOT close there
  const positions = [openPos("BUY", 1, 99), openPos("BUY", 2, 98)];
  assert.deepEqual(closeLevels(config, 99, positions), [2]);
});

// ---------- 7. Config validation ----------

test("config schema: leg takeProfit accepts number, null, omitted; rejects 0 and negative", () => {
  const base = baseConfig();
  const parse = (tp: unknown) => configSchema.safeParse({
    ...base,
    legs: [{ enabled: true, lotSize: 0.01, takeProfit: tp }, { enabled: true, lotSize: 0.01 }, { enabled: true, lotSize: 0.01 }]
  });
  assert.equal(parse(15).success, true);
  assert.equal(parse(null).success, true);
  assert.equal(parse(undefined).success, true);
  assert.equal(parse(0).success, false);
  assert.equal(parse(-2).success, false);
});

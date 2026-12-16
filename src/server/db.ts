import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defaultConfig } from "@/lib/default-config";
import { defaultSettings } from "@/lib/default-settings";
import type { AccountSnapshot, AppSettings, BrokerSnapshot, EntryStartGate, MarketState, Position, StrategyConfig, Tick, TradeIntent, TradeIntentRecord } from "@/lib/types";
import { asClearFlag } from "@/server/clear-flags";

const isProductionBuild = process.env.NEXT_PHASE === "phase-production-build";
const dbPath = isProductionBuild ? ":memory:" : resolve(process.env.DATABASE_PATH ?? "./data/trader.sqlite");
if (!isProductionBuild) mkdirSync(dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000");

const MAX_STORED_EVENTS = positiveNumber(process.env.MAX_STORED_EVENTS, 2000);
const EVENT_RETENTION_HOURS = positiveNumber(process.env.EVENT_RETENTION_HOURS, 24);
const IMPORTANT_EVENT_RETENTION_HOURS = positiveNumber(process.env.IMPORTANT_EVENT_RETENTION_HOURS, 168);
let eventWrites = 0;

const ERROR_EVENT_TYPES = new Set([
  "WORKER_ERROR",
  "TRADING_PAUSED_MT5_UNHEALTHY",
  "TRADING_RESUMED_MT5_HEALTHY",
  "ORDER_INTENT_FAILED",
  "PENDING_ORDER_ADAPTIVE_SYNC_FAILED",
  "WORKER_STOPPED_WITH_LAUNCHER"
]);

const TRADE_EVENT_TYPES = new Set([
  "ORDER_OPENED",
  "ORDER_CLOSED",
  "ALL_CLOSED",
  "PENDING_ORDER_FILLED",
  "BROKER_POSITION_RECONCILED_CLOSED",
  "MANUAL_ORDER_PLACED",
  "MANUAL_ORDER_UNPLACED",
  "MT5_CLEARED_ON_DISABLE",
  "MANUAL_CLOSE_ALL_REQUESTED",
  "STRATEGY_CLEAR_ALL"
]);

const IMPORTANT_EVENT_TYPES = new Set([
  ...ERROR_EVENT_TYPES,
  ...TRADE_EVENT_TYPES,
  "TRADING_ENABLED",
  "TRADING_DISABLED",
  "TRADING_DISABLED_FOR_DAY"
]);

db.exec(`
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  level_index INTEGER NOT NULL,
  level_price REAL NOT NULL,
  entry_price REAL NOT NULL,
  volume REAL NOT NULL,
  status TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  close_price REAL,
  broker_order_id TEXT,
  pnl REAL,
  re_entry_count INTEGER NOT NULL DEFAULT 0,
  strategy_mode TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_open_level
ON positions(symbol, side, level_index, level_price, status, strategy_mode)
WHERE status = 'OPEN';
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_level
ON positions(symbol, side, level_index, level_price, strategy_mode)
WHERE status IN ('OPEN', 'PENDING');
CREATE TABLE IF NOT EXISTS open_level_reservations (
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  level_index INTEGER NOT NULL,
  level_price REAL NOT NULL,
  strategy_mode TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY(symbol, side, level_index, level_price, strategy_mode)
);
CREATE TABLE IF NOT EXISTS intents (
  idempotency_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL,
  side TEXT,
  level_index INTEGER,
  level_price REAL,
  volume REAL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  broker_order_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_positions_status_opened
ON positions(status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_positions_opened
ON positions(opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_intents_created
ON intents(created_at DESC);
`);

migratePositionStrategyMode();
migratePositionFilledAt();
migrateLevelIdentity();
refreshOpenLevelReservations();
pruneEvents();

function stripRemovedConfigFields(config: StrategyConfig): StrategyConfig {
  const cleaned = { ...config } as StrategyConfig & Record<string, unknown>;
  delete cleaned.forceExitTime;
  delete cleaned.forceExitEnabled;
  delete cleaned.forceExitType;
  return cleaned;
}

function stripRemovedSettingsFields(settings: AppSettings): AppSettings {
  const cleaned = { ...settings } as AppSettings & Record<string, unknown>;
  delete cleaned.recentDailyResetTime;
  delete cleaned.recentLegCount;
  if (cleaned.adaptiveHighLowMode !== "auto" && cleaned.adaptiveHighLowMode !== "manual") {
    cleaned.adaptiveHighLowMode = "auto";
  }
  // Normalize clear toggles so VPS/JSON quirks ("true"/1) still honor an enabled switch.
  cleaned.directionSwitchClearPendingOrders = asClearFlag(cleaned.directionSwitchClearPendingOrders);
  cleaned.directionSwitchCloseLivePositions = asClearFlag(cleaned.directionSwitchCloseLivePositions);
  cleaned.modeSwitchClearPendingOrders = asClearFlag(cleaned.modeSwitchClearPendingOrders);
  cleaned.modeSwitchCloseLivePositions = asClearFlag(cleaned.modeSwitchCloseLivePositions);
  cleaned.disableClearPendingOrders = asClearFlag(cleaned.disableClearPendingOrders);
  cleaned.disableCloseLivePositions = asClearFlag(cleaned.disableCloseLivePositions);
  return cleaned;
}

function now() {
  return new Date().toISOString();
}

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function setJson(key: string, value: unknown) {
  db.prepare(
    "INSERT INTO kv(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).run(key, JSON.stringify(value), now());
}

function getJson<T>(key: string, fallback: T): T {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : fallback;
}

function getUpdatedAt(key: string) {
  const row = db.prepare("SELECT updated_at FROM kv WHERE key = ?").get(key) as { updated_at: string } | undefined;
  return row?.updated_at;
}

export const store = {
  getConfig(): StrategyConfig {
    const config = getJson<StrategyConfig>("config", defaultConfig);
    return stripRemovedConfigFields({ ...defaultConfig, ...config });
  },
  setConfig(config: StrategyConfig) {
    const cleaned = stripRemovedConfigFields(config);
    setJson("config", cleaned);
    this.event("CONFIG_UPDATED", cleaned);
  },
  getSettings(): AppSettings {
    const settings = getJson<AppSettings>("settings", defaultSettings);
    return stripRemovedSettingsFields({ ...defaultSettings, ...settings });
  },
  setSettings(settings: AppSettings) {
    const cleaned = stripRemovedSettingsFields(settings);
    setJson("settings", cleaned);
    this.event("SETTINGS_UPDATED", cleaned);
  },
  getMarket(): MarketState | null {
    return getJson<MarketState | null>("market", null);
  },
  setMarket(market: MarketState) {
    setJson("market", market);
  },
  getTick(): Tick | null {
    return getJson<Tick | null>("tick", null);
  },
  getTickUpdatedAt(): string | undefined {
    return getUpdatedAt("tick");
  },
  setTick(tick: Tick) {
    setJson("tick", tick);
  },
  getEntryGate(): EntryStartGate | null {
    return getJson<EntryStartGate | null>("entryGate", null);
  },
  setEntryGate(gate: EntryStartGate | null) {
    setJson("entryGate", gate);
    this.event("ENTRY_GATE_UPDATED", gate);
  },
  clearDailyRuntimeCache(symbol: string) {
    setJson("entryGate", null);
    db.prepare("DELETE FROM open_level_reservations WHERE symbol = ?").run(symbol);
    this.event("DAILY_RUNTIME_CACHE_CLEARED", { symbol });
  },
  getAccount(): AccountSnapshot {
    return getJson<AccountSnapshot>("account", {
      balance: 0,
      equity: 0,
      floatingPnl: 0,
      dailyRealizedPnl: 0
    });
  },
  setAccount(account: AccountSnapshot) {
    setJson("account", account);
  },
  getBrokerSnapshot(): BrokerSnapshot {
    return getJson<BrokerSnapshot>("brokerSnapshot", {
      positions: [],
      pendingOrders: [],
      updatedAt: ""
    });
  },
  setBrokerSnapshot(snapshot: Omit<BrokerSnapshot, "updatedAt">) {
    setJson("brokerSnapshot", { ...snapshot, updatedAt: now() });
  },
  getEnabled(): boolean {
    return getJson("enabled", false);
  },
  setEnabled(enabled: boolean) {
    setJson("enabled", enabled);
    this.event(enabled ? "TRADING_ENABLED" : "TRADING_DISABLED", { enabled });
  },
  getMt5UnhealthyPause(): { active: boolean; message?: string; at?: string; failures?: number } {
    return getJson("mt5UnhealthyPause", { active: false });
  },
  setMt5UnhealthyPause(message: string, failures: number) {
    setJson("mt5UnhealthyPause", { active: true, message, failures, at: now() });
  },
  clearMt5UnhealthyPause() {
    setJson("mt5UnhealthyPause", { active: false });
  },
  listLogs(kind: "errors" | "trades" | "all" = "all", limit = 100) {
    const capped = Math.max(1, Math.min(limit, 500));
    if (kind === "all") {
      return db.prepare("SELECT id, type, payload, created_at FROM events ORDER BY id DESC LIMIT ?").all(capped) as Array<{
        id: number;
        type: string;
        payload: string;
        created_at: string;
      }>;
    }
    const types = [...(kind === "errors" ? ERROR_EVENT_TYPES : TRADE_EVENT_TYPES)];
    const placeholders = types.map(() => "?").join(",");
    return db
      .prepare(`SELECT id, type, payload, created_at FROM events WHERE type IN (${placeholders}) ORDER BY id DESC LIMIT ?`)
      .all(...types, capped) as Array<{ id: number; type: string; payload: string; created_at: string }>;
  },
  cleanRuntimeState() {
    const clean = db.transaction(() => {
      const counts = {
        positions: (db.prepare("SELECT COUNT(*) AS count FROM positions").get() as { count: number }).count,
        intents: (db.prepare("SELECT COUNT(*) AS count FROM intents").get() as { count: number }).count,
        events: (db.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count,
        reservations: (db.prepare("SELECT COUNT(*) AS count FROM open_level_reservations").get() as { count: number }).count
      };

      db.prepare("DELETE FROM positions").run();
      db.prepare("DELETE FROM intents").run();
      db.prepare("DELETE FROM events").run();
      db.prepare("DELETE FROM open_level_reservations").run();
      db.prepare("DELETE FROM kv WHERE key IN ('market', 'tick', 'account', 'brokerSnapshot', 'entryGate', 'mt5UnhealthyPause')").run();
      setJson("enabled", false);
      setJson("mt5UnhealthyPause", { active: false });
      db.prepare("INSERT INTO events(type, payload, created_at) VALUES(?, ?, ?)").run("DATABASE_RUNTIME_CLEANED", JSON.stringify(counts), now());
      return counts;
    });
    const counts = clean();
    db.pragma("wal_checkpoint(TRUNCATE)");
    return counts;
  },
  listPositions(status?: "OPEN" | "PENDING" | "CLOSED" | "REJECTED", limit = 100): Position[] {
    const rows = (status
      ? db.prepare("SELECT * FROM positions WHERE status = ? ORDER BY opened_at DESC LIMIT ?").all(status, limit)
      : db.prepare("SELECT * FROM positions ORDER BY opened_at DESC LIMIT ?").all(limit)) as Array<Record<string, unknown>>;
    return rows.map(mapPosition);
  },
  listActivePositions(): Position[] {
    const rows = db
      .prepare("SELECT * FROM positions WHERE status IN ('OPEN', 'PENDING') ORDER BY opened_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapPosition);
  },
  countTodayTrades(sinceIso: string, symbol?: string) {
    const rows = (symbol
      ? db
          .prepare(
            `SELECT side, COUNT(*) AS count
             FROM positions
             WHERE (status = 'OPEN' OR (status = 'CLOSED' AND filled_at IS NOT NULL))
               AND COALESCE(filled_at, opened_at) >= ?
               AND symbol = ?
             GROUP BY side`
          )
          .all(sinceIso, symbol)
      : db
          .prepare(
            `SELECT side, COUNT(*) AS count
             FROM positions
             WHERE (status = 'OPEN' OR (status = 'CLOSED' AND filled_at IS NOT NULL))
               AND COALESCE(filled_at, opened_at) >= ?
             GROUP BY side`
          )
          .all(sinceIso)) as Array<{ side: string; count: number }>;
    const buy = Number(rows.find((row) => row.side === "BUY")?.count ?? 0);
    const sell = Number(rows.find((row) => row.side === "SELL")?.count ?? 0);
    return { buy, sell, total: buy + sell };
  },
  insertOpenPosition(position: Position) {
    db.prepare(`
      INSERT INTO positions(id, symbol, side, level_index, level_price, entry_price, volume, status, opened_at, filled_at, broker_order_id, re_entry_count, strategy_mode)
      VALUES(@id, @symbol, @side, @levelIndex, @levelPrice, @entryPrice, @volume, @status, @openedAt, @filledAt, @brokerOrderId, @reEntryCount, @strategyMode)
    `).run({
      ...position,
      filledAt: position.status === "OPEN" ? position.openedAt : null,
      strategyMode: position.strategyMode ?? null
    });
  },
  reserveOpenLevel(symbol: string, side: Position["side"], levelIndex: number, levelPrice: number, strategyMode?: AppSettings["adaptiveHighLowMode"]) {
    const mode = strategyMode ?? "";
    const reserve = db.transaction(() => {
      const open = db
        .prepare("SELECT 1 FROM positions WHERE symbol = ? AND side = ? AND ABS(level_price - ?) <= 0.05 AND status IN ('OPEN', 'PENDING') AND COALESCE(strategy_mode, '') IN ('', ?)")
        .get(symbol, side, levelPrice, mode);
      if (open) return false;
      const result = db
        .prepare("INSERT OR IGNORE INTO open_level_reservations(symbol, side, level_index, level_price, strategy_mode, created_at) VALUES(?, ?, ?, ?, ?, ?)")
        .run(symbol, side, levelIndex, levelPrice, mode, now());
      return result.changes === 1;
    });
    return reserve();
  },
  releaseOpenLevel(symbol: string, side: Position["side"], levelIndex: number, levelPrice?: number, strategyMode?: AppSettings["adaptiveHighLowMode"]) {
    const mode = strategyMode ?? "";
    // When mode is omitted, clear every strategy_mode for this level. Clears used to
    // pass no mode and left stale 'auto'/'manual'/'recent' locks behind, so the UI
    // showed Waiting while OPEN was skipped with "Level already open or reserved".
    if (levelPrice === undefined) {
      if (!mode) {
        db.prepare("DELETE FROM open_level_reservations WHERE symbol = ? AND side = ? AND level_index = ?")
          .run(symbol, side, levelIndex);
      } else {
        db.prepare("DELETE FROM open_level_reservations WHERE symbol = ? AND side = ? AND level_index = ? AND strategy_mode IN ('', ?)")
          .run(symbol, side, levelIndex, mode);
      }
      return;
    }
    if (!mode) {
      db.prepare("DELETE FROM open_level_reservations WHERE symbol = ? AND side = ? AND level_index = ? AND ABS(level_price - ?) <= 0.05")
        .run(symbol, side, levelIndex, levelPrice);
    } else {
      db.prepare("DELETE FROM open_level_reservations WHERE symbol = ? AND side = ? AND level_index = ? AND ABS(level_price - ?) <= 0.05 AND strategy_mode IN ('', ?)")
        .run(symbol, side, levelIndex, levelPrice, mode);
    }
  },
  refreshOpenLevelReservations() {
    refreshOpenLevelReservations();
  },
  releaseAllOpenLevels(symbol: string) {
    db.prepare("DELETE FROM open_level_reservations WHERE symbol = ?").run(symbol);
  },
  markPositionOpen(id: string, entryPrice: number, brokerOrderId?: string) {
    db.prepare("UPDATE positions SET status = 'OPEN', entry_price = ?, broker_order_id = ?, filled_at = COALESCE(filled_at, ?) WHERE id = ? AND status = 'PENDING'")
      .run(entryPrice, brokerOrderId ?? null, now(), id);
  },
  updatePendingPosition(id: string, patch: { levelPrice?: number; entryPrice?: number; volume?: number; brokerOrderId?: string }) {
    const updates: string[] = [];
    const values: unknown[] = [];
    if (patch.levelPrice !== undefined) {
      updates.push("level_price = ?");
      values.push(patch.levelPrice);
    }
    if (patch.entryPrice !== undefined) {
      updates.push("entry_price = ?");
      values.push(patch.entryPrice);
    }
    if (patch.volume !== undefined) {
      updates.push("volume = ?");
      values.push(patch.volume);
    }
    if (patch.brokerOrderId !== undefined) {
      updates.push("broker_order_id = ?");
      values.push(patch.brokerOrderId);
    }
    if (updates.length === 0) return;
    const update = db.transaction(() => {
      const current = db.prepare("SELECT symbol, side, level_index, level_price FROM positions WHERE id = ? AND status = 'PENDING'").get(id) as
        | { symbol: string; side: Position["side"]; level_index: number; level_price: number }
        | undefined;
      values.push(id);
      db.prepare(`UPDATE positions SET ${updates.join(", ")} WHERE id = ? AND status = 'PENDING'`).run(...values);
      if (current && patch.levelPrice !== undefined) {
        db.prepare("DELETE FROM open_level_reservations WHERE symbol = ? AND side = ? AND level_index = ? AND ABS(level_price - ?) <= 0.05")
          .run(current.symbol, current.side, current.level_index, current.level_price);
        db.prepare("INSERT OR IGNORE INTO open_level_reservations(symbol, side, level_index, level_price, created_at) VALUES(?, ?, ?, ?, ?)")
          .run(current.symbol, current.side, current.level_index, patch.levelPrice, now());
      }
    });
    update();
  },
  closePosition(id: string, closePrice: number, pnl: number) {
    db.prepare("UPDATE positions SET status = 'CLOSED', closed_at = ?, close_price = ?, pnl = ? WHERE id = ? AND status IN ('OPEN', 'PENDING')")
      .run(now(), closePrice, pnl, id);
  },
  disableLeg(symbol: string, levelIndex: number) {
    this.setLegEnabled(symbol, levelIndex, false);
  },
  setLegEnabled(symbol: string, levelIndex: number, enabled: boolean) {
    const config = this.getConfig();
    if (config.symbol !== symbol) return;
    const index = levelIndex - 1;
    if (!config.legs[index]) return;
    if (config.legs[index].enabled === enabled) return;
    const legs = config.legs.map((leg, legIndex) => (legIndex === index ? { ...leg, enabled } : leg));
    this.setConfig({ ...config, legs, maxLegs: legs.length });
  },
  createIntent(intent: TradeIntent, options?: { failedRetryAfterMs?: number }) {
    const record = {
      idempotencyKey: intent.idempotencyKey,
      symbol: intent.symbol,
      action: intent.action,
      side: intent.side,
      levelIndex: intent.levelIndex,
      levelPrice: intent.levelPrice,
      volume: intent.volume,
      reason: intent.reason,
      createdAt: now()
    };
    // FAILED intents used to reset to PENDING every worker tick (~500ms), which
    // flooded logs when env/config blocked every order (e.g. LIVE_TRADING_ENABLED).
    const failedRetryAfterMs = Math.max(5_000, options?.failedRetryAfterMs ?? 60_000);
    const failedRetryBefore = new Date(Date.now() - failedRetryAfterMs).toISOString();
    const result = db.prepare(`
      INSERT INTO intents(idempotency_key, symbol, action, side, level_index, level_price, volume, reason, created_at)
      VALUES(@idempotencyKey, @symbol, @action, @side, @levelIndex, @levelPrice, @volume, @reason, @createdAt)
      ON CONFLICT(idempotency_key) DO UPDATE SET
        symbol = excluded.symbol,
        action = excluded.action,
        side = excluded.side,
        level_index = excluded.level_index,
        level_price = excluded.level_price,
        volume = excluded.volume,
        reason = excluded.reason,
        status = 'PENDING',
        broker_order_id = NULL,
        error = NULL,
        created_at = excluded.created_at,
        completed_at = NULL
      WHERE intents.status = 'DONE'
         OR (intents.status = 'FAILED' AND intents.completed_at IS NOT NULL AND intents.completed_at <= @failedRetryBefore)
    `).run({ ...record, failedRetryBefore });
    return result.changes === 1;
  },
  /** Drop FAILED intents so Enable can retry immediately (e.g. after MT5 Algo was OFF). */
  clearFailedIntents(symbol?: string) {
    if (symbol) {
      return db.prepare("DELETE FROM intents WHERE status = 'FAILED' AND symbol = ?").run(symbol).changes;
    }
    return db.prepare("DELETE FROM intents WHERE status = 'FAILED'").run().changes;
  },
  /**
   * Drop stale PENDING intents that never completed (crash / stuck lock).
   * Fresh PENDING rows are left alone so an in-flight order is not duplicated.
   */
  clearStalePendingIntents(symbol: string, olderThanMs = 120_000) {
    const cutoff = new Date(Date.now() - Math.max(5_000, olderThanMs)).toISOString();
    return db.prepare("DELETE FROM intents WHERE status = 'PENDING' AND symbol = ? AND created_at <= ?").run(symbol, cutoff).changes;
  },
  completeIntent(idempotencyKey: string, brokerOrderId?: string) {
    db.prepare("UPDATE intents SET status = 'DONE', broker_order_id = ?, completed_at = ? WHERE idempotency_key = ?")
      .run(brokerOrderId ?? null, now(), idempotencyKey);
  },
  failIntent(idempotencyKey: string, error: string) {
    db.prepare("UPDATE intents SET status = 'FAILED', error = ?, completed_at = ? WHERE idempotency_key = ?")
      .run(error, now(), idempotencyKey);
    const intent = db.prepare("SELECT * FROM intents WHERE idempotency_key = ?").get(idempotencyKey) as Record<string, unknown> | undefined;
    this.event("ORDER_INTENT_FAILED", intent ? mapIntent(intent) : { idempotencyKey, error });
  },
  event(type: string, payload: unknown) {
    db.prepare("INSERT INTO events(type, payload, created_at) VALUES(?, ?, ?)").run(type, JSON.stringify(payload), now());
    eventWrites += 1;
    if (eventWrites % 250 === 0) {
      pruneEvents();
    }
  },
  recentEvents(limit = 80) {
    return db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as Array<{ id: number; type: string; payload: string; created_at: string }>;
  },
  recentIntents(limit = 40): TradeIntentRecord[] {
    const rows = db.prepare("SELECT * FROM intents ORDER BY created_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapIntent);
  },
  maintenance() {
    pruneEvents();
    db.pragma("wal_checkpoint(PASSIVE)");
  }
};

function pruneEvents() {
  const noiseCutoff = new Date(Date.now() - EVENT_RETENTION_HOURS * 60 * 60 * 1000).toISOString();
  const importantCutoff = new Date(Date.now() - IMPORTANT_EVENT_RETENTION_HOURS * 60 * 60 * 1000).toISOString();
  const importantTypes = [...IMPORTANT_EVENT_TYPES];
  const placeholders = importantTypes.map(() => "?").join(",");

  // Auto-clear noisy logs quickly; keep errors/trades longer.
  db.prepare(`DELETE FROM events WHERE created_at < ? AND type NOT IN (${placeholders})`).run(noiseCutoff, ...importantTypes);
  db.prepare(`DELETE FROM events WHERE created_at < ? AND type IN (${placeholders})`).run(importantCutoff, ...importantTypes);
  db.prepare("DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)").run(MAX_STORED_EVENTS);
}

function migrateLevelIdentity() {
  db.exec(`
    DROP INDEX IF EXISTS idx_open_level;
    DROP INDEX IF EXISTS idx_active_level;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_open_level
    ON positions(symbol, side, level_index, level_price, status, strategy_mode)
    WHERE status = 'OPEN';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_level
    ON positions(symbol, side, level_index, level_price, strategy_mode)
    WHERE status IN ('OPEN', 'PENDING');
  `);

  const reservationColumns = db.prepare("PRAGMA table_info(open_level_reservations)").all() as Array<{ name: string }>;
  const hasLevelPrice = reservationColumns.some((column) => column.name === "level_price");
  const hasStrategyMode = reservationColumns.some((column) => column.name === "strategy_mode");
  if (hasLevelPrice && hasStrategyMode) return;

  db.exec(`
    CREATE TABLE open_level_reservations_next (
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      level_index INTEGER NOT NULL,
      level_price REAL NOT NULL,
      strategy_mode TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY(symbol, side, level_index, level_price, strategy_mode)
    );
    INSERT OR IGNORE INTO open_level_reservations_next(symbol, side, level_index, level_price, strategy_mode, created_at)
    SELECT r.symbol, r.side, r.level_index, COALESCE(p.level_price, r.level_price, 0), COALESCE(p.strategy_mode, ''), r.created_at
    FROM open_level_reservations r
    LEFT JOIN positions p
      ON p.symbol = r.symbol
      AND p.side = r.side
      AND p.level_index = r.level_index
      AND p.status IN ('OPEN', 'PENDING');
    DROP TABLE open_level_reservations;
    ALTER TABLE open_level_reservations_next RENAME TO open_level_reservations;
  `);
}

function migratePositionStrategyMode() {
  const positionColumns = db.prepare("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
  if (positionColumns.some((column) => column.name === "strategy_mode")) return;
  db.prepare("ALTER TABLE positions ADD COLUMN strategy_mode TEXT").run();
}

function migratePositionFilledAt() {
  const positionColumns = db.prepare("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
  if (positionColumns.some((column) => column.name === "filled_at")) return;
  db.prepare("ALTER TABLE positions ADD COLUMN filled_at TEXT").run();
}

function refreshOpenLevelReservations() {
  db.exec(`
    DELETE FROM open_level_reservations
    WHERE NOT EXISTS (
      SELECT 1
      FROM positions p
      WHERE p.symbol = open_level_reservations.symbol
        AND p.side = open_level_reservations.side
        AND p.level_index = open_level_reservations.level_index
        AND ABS(p.level_price - open_level_reservations.level_price) <= 0.05
        AND COALESCE(p.strategy_mode, '') = open_level_reservations.strategy_mode
        AND p.status IN ('OPEN', 'PENDING')
    );
    INSERT OR IGNORE INTO open_level_reservations(symbol, side, level_index, level_price, strategy_mode, created_at)
    SELECT symbol, side, level_index, level_price, COALESCE(strategy_mode, ''), opened_at
    FROM positions
    WHERE status IN ('OPEN', 'PENDING');
  `);
}

function mapPosition(row: Record<string, unknown>): Position {
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    side: row.side as Position["side"],
    levelIndex: Number(row.level_index),
    levelPrice: Number(row.level_price),
    entryPrice: Number(row.entry_price),
    volume: Number(row.volume),
    status: row.status as Position["status"],
    openedAt: String(row.opened_at),
    closedAt: row.closed_at ? String(row.closed_at) : undefined,
    closePrice: row.close_price === null ? undefined : Number(row.close_price),
    brokerOrderId: row.broker_order_id ? String(row.broker_order_id) : undefined,
    pnl: row.pnl === null ? undefined : Number(row.pnl),
    reEntryCount: Number(row.re_entry_count),
    strategyMode: row.strategy_mode ? (String(row.strategy_mode) as Position["strategyMode"]) : undefined
  };
}

function mapIntent(row: Record<string, unknown>): TradeIntentRecord {
  return {
    idempotencyKey: String(row.idempotency_key),
    symbol: String(row.symbol),
    action: row.action as TradeIntentRecord["action"],
    side: row.side ? (row.side as TradeIntentRecord["side"]) : undefined,
    levelIndex: row.level_index === null ? undefined : Number(row.level_index),
    levelPrice: row.level_price === null ? undefined : Number(row.level_price),
    volume: row.volume === null ? undefined : Number(row.volume),
    reason: String(row.reason),
    status: row.status as TradeIntentRecord["status"],
    brokerOrderId: row.broker_order_id ? String(row.broker_order_id) : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: String(row.created_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined
  };
}

#!/usr/bin/env python3
"""Diagnose why Grid Trader engine is On/Off. Run on the same machine as the app (VPS)."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "trader.sqlite"

DISABLE_TYPES = (
    "TRADING_DISABLED",
    "TRADING_DISABLED_FOR_DAY",
    "TRADING_PAUSED_MT5_UNHEALTHY",
    "TRADING_ENABLED",
    "WORKER_ERROR",
    "WORKER_STOPPED_WITH_LAUNCHER",
    "ALL_CLOSED",
    "STRATEGY_CLEAR_ALL",
    "MT5_CLEARED_ON_DISABLE",
    "MANUAL_CLOSE_ALL_REQUESTED",
    "DATABASE_RUNTIME_CLEANED",
    "DATABASE_RUNTIME_CLEANED_ON_CONFIG_SAVE",
    "DAILY_RUNTIME_CACHE_CLEARED",
)


def kv(con: sqlite3.Connection, key: str):
    row = con.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
    if not row:
        return None
    try:
        return json.loads(row[0])
    except Exception:
        return row[0]


def payload_obj(raw: str):
    try:
        return json.loads(raw or "{}")
    except Exception:
        return {"raw": raw}


def explain_disable(event_type: str, payload: dict) -> str:
    reason = str(payload.get("reason") or "")
    message = str(payload.get("message") or "")
    if event_type == "TRADING_DISABLED_FOR_DAY":
        if "take profit" in reason.lower() or "Daily take profit" in reason:
            return "AUTO: Daily Take Profit hit -> engine locked for the day"
        if "drawdown" in reason.lower():
            return "AUTO: Daily Drawdown limit hit -> engine locked for the day"
        return f"AUTO: Day lock ({reason or 'no reason field'})"
    if event_type == "TRADING_PAUSED_MT5_UNHEALTHY":
        return f"AUTO: MT5/worker unhealthy pause ({message or 'no message'})"
    if event_type == "WORKER_STOPPED_WITH_LAUNCHER":
        return f"AUTO: Launcher/Chrome closed ({message or 'no message'})"
    if event_type == "TRADING_DISABLED":
        return "API/UI Disable path (Enable toggle / close-all / setEnabled false)"
    if event_type == "MT5_CLEARED_ON_DISABLE":
        return "UI/API Disable cleared MT5 orders"
    if event_type == "MANUAL_CLOSE_ALL_REQUESTED":
        return "Manual Close All requested (also disables engine)"
    if event_type == "DATABASE_RUNTIME_CLEANED":
        return "Runtime DB cleaned (sets enabled=false inside clean)"
    if event_type == "DATABASE_RUNTIME_CLEANED_ON_CONFIG_SAVE":
        return "Config save cleaned runtime (re-enables only if it was already enabled)"
    if event_type == "ALL_CLOSED":
        return f"CLOSE_ALL executed ({reason or payload.get('reason') or 'strategy clear'})"
    if event_type == "STRATEGY_CLEAR_ALL":
        return "Strategy CLEAR_ALL sent to MT5"
    if event_type == "WORKER_ERROR":
        return f"Worker error logged ({message or payload})"
    if event_type == "TRADING_ENABLED":
        return "Engine turned ON"
    return event_type


def main() -> int:
    db_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DB
    if not db_path.exists():
        print(f"DB NOT FOUND: {db_path}")
        print("Usage: python scripts/diagnose_engine.py [path\\to\\trader.sqlite]")
        return 1

    con = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row

    enabled = kv(con, "enabled")
    config = kv(con, "config") or {}
    settings = kv(con, "settings") or {}
    account = kv(con, "account") or {}
    market = kv(con, "market") or {}
    tick = kv(con, "tick") or {}
    broker = kv(con, "brokerSnapshot") or {}
    gate = kv(con, "entryGate")

    print("=" * 72)
    print("GRID TRADER ENGINE DIAGNOSE")
    print("=" * 72)
    print(f"DB: {db_path}")
    print()
    print("--- CURRENT STATE ---")
    print(f"Engine enabled: {enabled}")
    print(f"Symbol: {config.get('symbol')}")
    print(f"Direction: {config.get('direction')}")
    print(f"Daily Take Profit: {config.get('dailyTakeProfit')}")
    print(f"Daily Drawdown %: {config.get('dailyDrawdown')}")
    print(f"Basket TP: {config.get('basketTakeProfit')} | Basket SL: {config.get('basketStopLoss')}")
    print(f"Force Exit: enabled={config.get('forceExitEnabled')} time={config.get('forceExitTime')}")
    print(f"Re-entry: {config.get('enableReEntry')} max={config.get('maxReEntriesPerLevel')}")
    print(f"maxLots={config.get('maxLots')} maxExposure={config.get('maxExposure')}")
    print(f"Mode: {settings.get('adaptiveHighLowMode')} | tickExecutionEnabled={settings.get('tickExecutionEnabled')}")
    print(f"Disable clears pending={settings.get('disableClearPendingOrders')} live={settings.get('disableCloseLivePositions')}")
    print()
    print("--- ACCOUNT / MARKET ---")
    print(f"Balance={account.get('balance')} Equity={account.get('equity')} Floating={account.get('floatingPnl')} DailyRealized={account.get('dailyRealizedPnl')}")
    day_pnl = float(account.get("dailyRealizedPnl") or 0) + float(account.get("floatingPnl") or 0)
    dtp = float(config.get("dailyTakeProfit") or 0)
    print(f"Day PnL (realized+floating) = {day_pnl}")
    if dtp > 0:
        print(f"Daily TP threshold = {dtp} | HIT NOW? {day_pnl >= dtp}")
    else:
        print("Daily TP threshold = 0 (feature off)")
    print(f"Adaptive High/Low = {market.get('adaptiveHigh')} / {market.get('adaptiveLow')} day={market.get('day')}")
    print(f"Tick bid/ask/last = {tick.get('bid')} / {tick.get('ask')} / {tick.get('last')} time={tick.get('time')}")
    print(f"Broker error field = {broker.get('error')!r}")
    print(f"Broker open positions = {len(broker.get('positions') or [])}")
    print(f"Broker pending orders = {len(broker.get('pendingOrders') or [])}")
    print(f"Entry gate = {gate}")

    print()
    print("--- POSITION COUNTS IN APP DB ---")
    for row in con.execute("SELECT status, side, COUNT(*) AS c FROM positions GROUP BY status, side ORDER BY status, side"):
        print(dict(row))

    print()
    print("--- LAST ENABLE/DISABLE RELATED EVENTS ---")
    placeholders = ",".join("?" for _ in DISABLE_TYPES)
    rows = con.execute(
        f"""
        SELECT id, type, created_at, payload
        FROM events
        WHERE type IN ({placeholders})
        ORDER BY id DESC
        LIMIT 40
        """,
        DISABLE_TYPES,
    ).fetchall()

    if not rows:
        print("No enable/disable-related events found in events table.")
    else:
        for row in rows:
            payload = payload_obj(row["payload"])
            print(f"#{row['id']} | {row['created_at']} | {row['type']}")
            print(f"    -> {explain_disable(row['type'], payload)}")
            interesting = {k: payload.get(k) for k in ("reason", "message", "consecutiveWorkerFailures", "enabled", "symbol", "clearPendingOrders", "closeLivePositions") if k in payload}
            if interesting:
                print(f"    payload: {interesting}")

    # Verdict from newest decisive event
    print()
    print("--- VERDICT ---")
    decisive = None
    for row in rows:
        if row["type"] in (
            "TRADING_ENABLED",
            "TRADING_DISABLED",
            "TRADING_DISABLED_FOR_DAY",
            "TRADING_PAUSED_MT5_UNHEALTHY",
            "WORKER_STOPPED_WITH_LAUNCHER",
            "MANUAL_CLOSE_ALL_REQUESTED",
        ):
            decisive = row
            break

    if enabled is True:
        print("Engine is currently ON.")
    elif enabled is False:
        print("Engine is currently OFF.")
    else:
        print(f"Engine flag missing/unknown: {enabled!r} (default on boot is false if key absent)")

    if decisive:
        payload = payload_obj(decisive["payload"])
        print(f"Latest decisive event: {decisive['type']} @ {decisive['created_at']}")
        print(f"Exact cause: {explain_disable(decisive['type'], payload)}")
        if decisive["type"] == "TRADING_ENABLED" and enabled is False:
            print("NOTE: Last decisive event was ENABLE, but enabled flag is now false -> a later disable path ran (check events above).")
        if decisive["type"] != "TRADING_ENABLED" and enabled is True:
            print("NOTE: Last decisive event looks like disable/pause, but enabled flag is now true -> someone/something re-enabled later.")
    else:
        print("Could not find a decisive enable/disable event. Engine may never have been enabled, or events were cleaned.")

    if dtp > 0 and day_pnl >= dtp and enabled is False:
        print("NOTE: Daily TP condition is currently true; this alone can auto-disable without any MT5 error.")

    print("=" * 72)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

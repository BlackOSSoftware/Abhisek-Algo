#!/usr/bin/env python3
"""Explain why grid legs are not being placed. Run on the same machine as the app (VPS).

Usage: python scripts/diagnose_entry.py [path\\to\\trader.sqlite]
Mirrors evaluateStrategy/entryIntents in src/server/strategy-engine.ts.
"""

from __future__ import annotations

import json
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "trader.sqlite"


def kv(con: sqlite3.Connection, key: str):
    row = con.execute("SELECT value, updated_at FROM kv WHERE key = ?", (key,)).fetchone()
    if not row:
        return None, None
    try:
        return json.loads(row[0]), row[1]
    except Exception:
        return row[0], row[1]


def read_env() -> dict[str, str]:
    env_file = ROOT / ".env"
    values: dict[str, str] = {}
    if not env_file.exists():
        return values
    for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def minutes_of(hhmm: str) -> int:
    h, m = (hhmm or "00:00").split(":")[:2]
    return int(h) * 60 + int(m)


def is_time_between(start: str, end: str, now: datetime) -> bool:
    current = now.hour * 60 + now.minute
    a, b = minutes_of(start), minutes_of(end)
    return a <= current <= b if a <= b else (current >= a or current <= b)


def is_past(t: str, now: datetime) -> bool:
    return now.hour * 60 + now.minute >= minutes_of(t)


def grid_distance(config: dict, anchor: float) -> float:
    if config.get("gridType") == "percentage":
        return anchor * float(config.get("gridDistance") or 0) / 100
    return float(config.get("gridDistance") or 0)


def take_profit_distance(config: dict, entry: float, level_index: int) -> float:
    legs = config.get("legs") or []
    leg = legs[level_index - 1] if 0 < level_index <= len(legs) else {}
    value = leg.get("takeProfit") if isinstance(leg, dict) else None
    if value is None or (isinstance(value, (int, float)) and value <= 0):
        value = config.get("individualTakeProfit") or 0
    if config.get("takeProfitType") == "percentage":
        return entry * float(value) / 100
    return float(value)


def lot_for(config: dict, level_index: int) -> float:
    legs = config.get("legs") or []
    if 0 < level_index <= len(legs):
        return float(legs[level_index - 1].get("lotSize") or 0)
    return float(config.get("lotSize") or 0)


def main() -> int:
    db_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DB
    if not db_path.exists():
        print(f"DB NOT FOUND: {db_path}")
        return 1
    con = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row

    env = read_env()
    config, _ = kv(con, "config")
    settings, _ = kv(con, "settings")
    enabled, enabled_at = kv(con, "enabled")
    market, market_at = kv(con, "market")
    tick, tick_at = kv(con, "tick")
    account, _ = kv(con, "account")
    gate, _ = kv(con, "entryGate")
    pause, _ = kv(con, "mt5UnhealthyPause")
    broker, _ = kv(con, "brokerSnapshot")
    config = config or {}
    settings = settings or {}
    account = account or {}
    broker = broker or {}

    symbol = config.get("symbol")
    direction = config.get("direction")
    mode = settings.get("adaptiveHighLowMode") or "auto"
    now_local = datetime.now()
    offset = int(env.get("TRADING_TIMEZONE_OFFSET_MINUTES") or 330)
    day_key = (datetime.now(timezone.utc) + timedelta(minutes=offset)).strftime("%Y-%m-%d")

    print("=" * 72)
    print("GRID ENTRY DIAGNOSE")
    print("=" * 72)
    print(f"DB: {db_path}")
    print(f"Machine local time: {now_local:%Y-%m-%d %H:%M:%S}  (session/cutoff use THIS clock)")
    print(f"Symbol={symbol} Direction={direction} Mode={mode} StopLoss={config.get('stopLoss')}")
    print(f"Grid={config.get('gridType')} {config.get('gridDistance')}  Legs={len(config.get('legs') or [])}")
    print(f"maxLots={config.get('maxLots')} maxExposure={config.get('maxExposure')} reEntry={config.get('enableReEntry')} maxReEntries={config.get('maxReEntriesPerLevel')}")
    print(f"Market adaptiveHigh/Low={market and market.get('adaptiveHigh')} / {market and market.get('adaptiveLow')} day={market and market.get('day')} (updated {market_at})")
    print(f"Tick bid/ask={tick and tick.get('bid')} / {tick and tick.get('ask')} (updated {tick_at})")
    print()

    blockers: list[str] = []
    if env.get("LIVE_TRADING_ENABLED", "").lower() != "true":
        blockers.append(".env LIVE_TRADING_ENABLED is not true (orders never sent)")
    if enabled is not True:
        blockers.append(f"Engine is OFF (enabled={enabled}, at {enabled_at})")
    if not settings.get("tickExecutionEnabled"):
        blockers.append("Settings -> MT5 order sync (tickExecutionEnabled) is OFF")
    if isinstance(pause, dict) and pause.get("active"):
        blockers.append(f"MT5 unhealthy pause active: {pause.get('message')}")
    if broker.get("error"):
        blockers.append(f"Broker/worker error: {broker.get('error')}")
    if not market:
        blockers.append("Market snapshot missing (MT5 day candle unavailable)")
    if tick_at:
        try:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(tick_at.replace("Z", "+00:00"))).total_seconds()
            if age > 30:
                blockers.append(f"Tick is {int(age)}s old -> worker probably NOT running")
        except Exception:
            pass
    if not is_time_between(config.get("tradingStartTime", "00:00"), config.get("tradingEndTime", "23:59"), now_local):
        blockers.append(f"Outside trading session {config.get('tradingStartTime')}-{config.get('tradingEndTime')} (machine time {now_local:%H:%M})")
    if is_past(config.get("entryCutoffTime", "23:59"), now_local):
        blockers.append(f"Entry cutoff {config.get('entryCutoffTime')} already passed (machine time {now_local:%H:%M})")
    spread = abs(float((tick or {}).get("ask") or 0) - float((tick or {}).get("bid") or 0))
    if config.get("enableSpreadFilter") and spread > float(config.get("maxSpread") or 0):
        blockers.append(f"Spread filter: spread {spread:.2f} > max {config.get('maxSpread')}")
    for side_name, flag in (("BUY", "recentHighReady"), ("SELL", "recentLowReady")):
        if market and market.get(flag) is False and direction in (side_name.lower(), "both"):
            blockers.append(f"{side_name} side not ready ({flag}=false)")
    day_pnl = float(account.get("dailyRealizedPnl") or 0) + float(account.get("floatingPnl") or 0)
    dtp = float(config.get("dailyTakeProfit") or 0)
    if dtp > 0 and day_pnl >= dtp:
        blockers.append(f"Daily TP hit: day PnL {day_pnl:.2f} >= {dtp} (CLOSE_ALL + day lock)")

    def mode_ok(row) -> bool:
        return not row["strategy_mode"] or row["strategy_mode"] == mode

    active = [r for r in con.execute("SELECT * FROM positions WHERE status IN ('OPEN','PENDING')") if mode_ok(r)]
    closed = [r for r in con.execute("SELECT * FROM positions WHERE status = 'CLOSED' ORDER BY opened_at DESC LIMIT 500") if mode_ok(r)]
    current_lots = sum(float(r["volume"]) for r in active)
    print("--- ACTIVE POSITIONS IN APP DB (count toward maxLots/maxExposure) ---")
    for r in con.execute("SELECT side, status, COUNT(*) c, SUM(volume) lots FROM positions WHERE status IN ('OPEN','PENDING') GROUP BY side, status"):
        print(f"  {r['side']} {r['status']}: {r['c']} rows, {r['lots']:.2f} lots")
    print(f"  currentLots used by engine = {current_lots:.2f}")
    print()

    print("--- GLOBAL BLOCKERS ---")
    if blockers:
        for b in blockers:
            print(f"  [BLOCK] {b}")
    else:
        print("  none")
    print()

    sides = ["BUY", "SELL"] if direction == "both" else [str(direction or "").upper()]
    legs = config.get("legs") or []
    stop_loss = float(config.get("stopLoss") or 0)
    max_lots = float(config.get("maxLots") or 0)
    max_exposure = float(config.get("maxExposure") or 0)
    for side in sides:
        if not market or not tick:
            break
        anchor = float(market.get("adaptiveHigh") if side == "BUY" else market.get("adaptiveLow"))
        price = float(tick.get("ask") if side == "BUY" else tick.get("bid"))
        distance = grid_distance(config, anchor)
        print(f"--- {side} LEGS (anchor {anchor}, trigger price {price}, step {distance}) ---")
        placeable = 0
        for i in range(1, len(legs) + 1):
            leg = legs[i - 1]
            level = anchor - i * distance if side == "BUY" else anchor + i * distance
            reason = ""
            if not leg.get("enabled", True):
                reason = "leg disabled"
            elif level <= 0:
                reason = "invalid level price"
            elif stop_loss > 0 and ((side == "BUY" and level <= stop_loss) or (side == "SELL" and level >= stop_loss)):
                reason = f"beyond Stop Loss {stop_loss}"
            elif any(r["side"] == side and abs(float(r["level_price"]) - level) <= 0.05 for r in active):
                reason = "already OPEN/PENDING in app DB"
            elif not (level < price if side == "BUY" else level > price):
                reason = "price already past level (not waiting)"
            else:
                tp_closed = [
                    r for r in closed
                    if r["symbol"] == symbol and r["side"] == side and int(r["level_index"]) == i
                    and abs(float(r["level_price"]) - level) <= 0.05 and r["close_price"] is not None
                    and (
                        float(r["close_price"]) >= float(r["entry_price"]) + take_profit_distance(config, float(r["entry_price"]), i)
                        if side == "BUY"
                        else float(r["close_price"]) <= float(r["entry_price"]) - take_profit_distance(config, float(r["entry_price"]), i)
                    )
                ]
                re_entry = 0
                if tp_closed:
                    if not config.get("enableReEntry"):
                        reason = "re-entry OFF and this level already hit TP"
                    else:
                        re_entry = max(int(r["re_entry_count"]) for r in tp_closed) + 1
                        if re_entry > int(config.get("maxReEntriesPerLevel") or 0):
                            reason = f"max re-entries reached ({re_entry - 1})"
                if not reason and gate and gate.get("day") == (market.get("day") or day_key) and gate.get("symbol") == symbol:
                    locked = any(l.get("side") == side and int(l.get("levelIndex")) == i for l in gate.get("lockedLevels") or [])
                    anchor_moved = (side == "BUY" and gate.get("buyAnchor") is not None and anchor > gate["buyAnchor"]) or (
                        side == "SELL" and gate.get("sellAnchor") is not None and anchor < gate["sellAnchor"]
                    )
                    recovered = price >= level if side == "BUY" else price <= level
                    if locked and not anchor_moved and not recovered:
                        reason = "start locked (price was past level at Enable)"
                volume = lot_for(config, i)
                if not reason and (current_lots + volume > max_lots or current_lots + volume > max_exposure):
                    reason = f"lot limit: {current_lots:.2f}+{volume:.2f} > maxLots {max_lots} / maxExposure {max_exposure}"
                if not reason:
                    key = f"{mode}:{symbol}:{side}:{i}:{level:.5f}:{re_entry}:open"
                    row = con.execute("SELECT status, error, created_at, completed_at FROM intents WHERE idempotency_key = ?", (key,)).fetchone()
                    if row and row["status"] == "PENDING":
                        reason = f"intent stuck PENDING since {row['created_at']} (never retried)"
                    elif row and row["status"] == "FAILED":
                        reason = f"intent FAILED at {row['completed_at']}: {row['error']}"
                    else:
                        reason = "OK -> engine should place this"
                        placeable += 1
            print(f"  Leg {i:>2} @ {level:.2f}: {reason}")
        print(f"  => {placeable} leg(s) placeable right now")
        print()

    print("--- STUCK / FAILED INTENTS ---")
    for r in con.execute(
        "SELECT status, COUNT(*) c, MIN(created_at) oldest FROM intents WHERE status IN ('PENDING','FAILED') AND symbol = ? GROUP BY status",
        (symbol,),
    ):
        print(f"  {r['status']}: {r['c']} (oldest {r['oldest']})")
    print()
    print("--- LAST 10 EVENTS ---")
    for r in con.execute("SELECT id, type, created_at, payload FROM events ORDER BY id DESC LIMIT 10"):
        print(f"  #{r['id']} {r['created_at']} {r['type']} {str(r['payload'])[:160]}")
    print("=" * 72)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

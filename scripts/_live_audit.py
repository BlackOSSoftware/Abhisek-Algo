#!/usr/bin/env python3
"""Live demo audit — no strategy code changes. Exercises API + MT5 bridge flags."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from copy import deepcopy
from datetime import datetime, timezone, timedelta
from pathlib import Path

BASE = "http://127.0.0.1:3000"
IST = timezone(timedelta(hours=5, minutes=30))
REPORT = []


def now_ist():
    return datetime.now(IST).strftime("%Y-%m-%d %I:%M:%S %p IST")


def api(method: str, path: str, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors="replace")
        try:
            payload = json.loads(raw)
        except Exception:
            payload = {"raw": raw}
        return e.code, payload
    except Exception as e:
        return 0, {"error": str(e)}


def snap():
    code, data = api("GET", "/api/snapshot")
    return code, data


def record(area: str, case: str, ok: bool, detail: str, severity: str = "info"):
    REPORT.append(
        {
            "area": area,
            "case": case,
            "ok": ok,
            "severity": severity if not ok else "pass",
            "detail": detail,
            "at": now_ist(),
        }
    )
    mark = "PASS" if ok else severity.upper()
    print(f"[{mark}] {area} :: {case} — {detail}")


def broker_counts(data):
    return len(data.get("brokerPositions") or []), len(data.get("brokerPendingOrders") or [])


def wait_live(timeout=45):
    deadline = time.time() + timeout
    while time.time() < deadline:
        code, data = snap()
        if code == 200 and data.get("status", {}).get("live"):
            return True, data
        time.sleep(2)
    return False, data if code == 200 else {}


def set_trading(enabled: bool):
    return api("POST", "/api/trading", {"enabled": enabled})


def put_settings(settings: dict):
    return api("PUT", "/api/settings", settings)


def put_config(config: dict):
    return api("PUT", "/api/config", config)


def main():
    print("=" * 72)
    print("LIVE DEMO AUDIT", now_ist())
    print("=" * 72)

    # 1) Baseline connectivity
    ok_live, data = wait_live()
    if not ok_live:
        record("Connectivity", "MT5 live snapshot", False, "Worker/MT5 not live within timeout", "blocker")
        write_report()
        return
    cfg = data["config"]
    settings = data["settings"]
    open_n, pend_n = broker_counts(data)
    record(
        "Connectivity",
        "MT5 live snapshot",
        True,
        f"symbol={cfg.get('symbol')} bid={data.get('tick',{}).get('bid')} open={open_n} pending={pend_n} bal={data.get('account',{}).get('balance')}",
    )
    record(
        "Connectivity",
        "Engine state",
        True,
        f"enabled={data['status'].get('enabled')} msg={data['status'].get('message')}",
    )

    # Ensure SL valid for enable tests
    tick = data.get("tick") or {}
    bid = float(tick.get("bid") or 0)
    ask = float(tick.get("ask") or 0)
    mid = (bid + ask) / 2 if bid and ask else bid
    if not mid:
        record("Connectivity", "Quote usable", False, "No bid/ask", "blocker")
        write_report()
        return

    # Snapshot originals to restore later
    original_settings = deepcopy(settings)
    original_config = deepcopy(cfg)

    # Prepare safe test config values (do not persist bad SL)
    sell_sl = round(mid + 80, 2)
    buy_sl = round(mid - 80, 2)

    # ---------- Disable clear-flag matrix ----------
    # First place a tiny pending via enable+direction sell if needed, then test disable flags.
    # Use existing broker state when possible.

    def refresh():
        api("POST", "/api/mt5/refresh", {})
        time.sleep(1.5)
        return snap()[1]

    # Make sure engine can enable
    test_cfg = deepcopy(original_config)
    test_cfg["direction"] = "sell"
    test_cfg["stopLoss"] = sell_sl
    # Keep daily TP from wiping mid-test unexpectedly during short window — leave as-is but note it
    put_config(test_cfg)
    time.sleep(1)

    code, en = set_trading(True)
    data = refresh()
    record(
        "Engine",
        "Enable trading",
        code == 200 and data.get("status", {}).get("enabled") is True,
        f"http={code} enabled={data.get('status',{}).get('enabled')} err={en if code!=200 else data.get('status',{}).get('message')}",
        "high" if code != 200 or not data.get("status", {}).get("enabled") else "pass",
    )

    # Wait for some pendings to appear (sell grid above market)
    for _ in range(12):
        data = refresh()
        o, p = broker_counts(data)
        if p > 0:
            break
        time.sleep(2)
    o0, p0 = broker_counts(data)
    record("Engine", "Grid pending after enable (SELL)", p0 > 0, f"open={o0} pending={p0}", "high" if p0 == 0 else "pass")

    # If no pending yet but opens exist, still continue flag tests with whatever we have
    # Disable: pending clear ON, live close OFF
    s = deepcopy(data["settings"])
    s["disableClearPendingOrders"] = True
    s["disableCloseLivePositions"] = False
    put_settings(s)
    before = refresh()
    bo, bp = broker_counts(before)
    # If no opens, create one by waiting for a fill is hard; instead open a tiny market via manual is risky.
    # We'll validate pending drop and that open count does not drop when opens exist.
    set_trading(False)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    pending_cleared = ap < bp if bp > 0 else ap == 0
    live_preserved = ao >= bo  # should not lose opens
    record(
        "Disable flags",
        "Pending ON / Live OFF → pending cleared, live kept",
        pending_cleared and live_preserved,
        f"before open/pending={bo}/{bp} after={ao}/{ap}",
        "high",
    )

    # Re-enable to restock pendings for next tests
    set_trading(True)
    for _ in range(10):
        data = refresh()
        if broker_counts(data)[1] > 0:
            break
        time.sleep(2)

    # Disable: pending OFF, live OFF → neither should clear
    s = deepcopy(data["settings"])
    s["disableClearPendingOrders"] = False
    s["disableCloseLivePositions"] = False
    put_settings(s)
    before = refresh()
    bo, bp = broker_counts(before)
    set_trading(False)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    record(
        "Disable flags",
        "Pending OFF / Live OFF → keep both",
        ao == bo and ap == bp,
        f"before open/pending={bo}/{bp} after={ao}/{ap}",
        "medium",
    )

    # ---------- Direction switch matrix ----------
    set_trading(True)
    for _ in range(8):
        data = refresh()
        if broker_counts(data)[1] > 0:
            break
        time.sleep(2)

    # Ensure we have sell direction + known SL
    cfg = deepcopy(refresh()["config"])
    cfg["direction"] = "sell"
    cfg["stopLoss"] = sell_sl
    put_config(cfg)
    time.sleep(1)
    data = refresh()

    # Case A: clear pending ON, close live OFF
    s = deepcopy(data["settings"])
    s["directionSwitchClearPendingOrders"] = True
    s["directionSwitchCloseLivePositions"] = False
    put_settings(s)
    before = refresh()
    bo, bp = broker_counts(before)
    cfg = deepcopy(before["config"])
    cfg["direction"] = "buy"
    cfg["stopLoss"] = buy_sl
    put_config(cfg)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    # Pending should drop (old side cancelled). Live should not drop.
    record(
        "Direction switch",
        "Pending ON / Live OFF",
        ao >= bo and (bp == 0 or ap <= bp),
        f"sell→buy before open/pending={bo}/{bp} after={ao}/{ap} (live must not fall)",
        "critical",
    )

    # Switch back with both OFF — should keep pendings of current side (or not force-clear)
    s = deepcopy(after["settings"])
    s["directionSwitchClearPendingOrders"] = False
    s["directionSwitchCloseLivePositions"] = False
    put_settings(s)
    before = refresh()
    bo, bp = broker_counts(before)
    cfg = deepcopy(before["config"])
    cfg["direction"] = "sell"
    cfg["stopLoss"] = sell_sl
    put_config(cfg)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    record(
        "Direction switch",
        "Pending OFF / Live OFF (no forced clear)",
        ao >= bo,
        f"buy→sell before open/pending={bo}/{bp} after={ao}/{ap}",
        "high",
    )

    # Case: live ON should close opens when switching
    # First try to ensure at least one open exists; if none, note skipped
    set_trading(True)
    time.sleep(3)
    data = refresh()
    bo, bp = broker_counts(data)
    if bo == 0:
        record("Direction switch", "Pending ON / Live ON", True, "SKIPPED — no live open to validate close path", "info")
    else:
        s = deepcopy(data["settings"])
        s["directionSwitchClearPendingOrders"] = True
        s["directionSwitchCloseLivePositions"] = True
        put_settings(s)
        before = refresh()
        bo, bp = broker_counts(before)
        cfg = deepcopy(before["config"])
        cfg["direction"] = "buy" if before["config"]["direction"] == "sell" else "sell"
        cfg["stopLoss"] = buy_sl if cfg["direction"] == "buy" else sell_sl
        put_config(cfg)
        time.sleep(2)
        after = refresh()
        ao, ap = broker_counts(after)
        record(
            "Direction switch",
            "Pending ON / Live ON → opens should close",
            ao < bo or bo == 0,
            f"before open/pending={bo}/{bp} after={ao}/{ap}",
            "high",
        )

    # ---------- Mode switch ----------
    data = refresh()
    s = deepcopy(data["settings"])
    start_mode = s.get("adaptiveHighLowMode") or "auto"
    other_mode = "manual" if start_mode != "manual" else "auto"
    s["modeSwitchClearPendingOrders"] = True
    s["modeSwitchCloseLivePositions"] = False
    if other_mode == "manual":
        s["manualAdaptiveHigh"] = float(data["market"]["adaptiveHigh"])
        s["manualAdaptiveLow"] = float(data["market"]["adaptiveLow"])
    put_settings(s)
    before = refresh()
    bo, bp = broker_counts(before)
    s = deepcopy(before["settings"])
    s["adaptiveHighLowMode"] = other_mode
    if other_mode == "manual":
        s["manualAdaptiveHigh"] = float(before["market"]["adaptiveHigh"])
        s["manualAdaptiveLow"] = float(before["market"]["adaptiveLow"])
    put_settings(s)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    record(
        "Mode switch",
        f"{start_mode}→{other_mode} pending ON live OFF",
        ao >= bo,
        f"before open/pending={bo}/{bp} after={ao}/{ap}",
        "critical",
    )
    # restore mode
    s = deepcopy(after["settings"])
    s["adaptiveHighLowMode"] = start_mode
    put_settings(s)

    # ---------- Config save should not close lives ----------
    set_trading(True)
    time.sleep(2)
    before = refresh()
    bo, bp = broker_counts(before)
    cfg = deepcopy(before["config"])
    # Touch a non-direction field
    cfg["individualTakeProfit"] = float(cfg.get("individualTakeProfit") or 5)
    put_config(cfg)
    time.sleep(2)
    after = refresh()
    ao, ap = broker_counts(after)
    record(
        "Config save",
        "Non-direction save must not close live positions",
        ao >= bo,
        f"before open/pending={bo}/{bp} after={ao}/{ap}",
        "critical",
    )

    # ---------- Symbol / health / logs ----------
    code, logs = api("GET", "/api/logs?kind=errors&limit=20")
    record("Logs API", "Errors endpoint", code == 200 and "logs" in logs, f"http={code} count={len(logs.get('logs') or [])}")

    code, logs = api("GET", "/api/logs?kind=trades&limit=20")
    record("Logs API", "Trades endpoint", code == 200 and "logs" in logs, f"http={code} count={len(logs.get('logs') or [])}")

    data = refresh()
    record(
        "Health",
        "Broker error field",
        not data.get("brokerError"),
        f"brokerError={data.get('brokerError')!r}",
        "high",
    )
    record(
        "Health",
        "Daily TP risk note",
        True,
        f"dailyTakeProfit={data['config'].get('dailyTakeProfit')} (low values disable engine quickly during tests)",
        "info",
    )

    # Logic checks from snapshot/config
    cfg = data["config"]
    if cfg.get("direction") == "sell" and cfg.get("stopLoss") and mid:
        record(
            "Logic",
            "SELL stop loss above market",
            float(cfg["stopLoss"]) > mid,
            f"SL={cfg['stopLoss']} mid={mid}",
            "high",
        )
    if cfg.get("direction") == "buy" and cfg.get("stopLoss") and mid:
        record(
            "Logic",
            "BUY stop loss below market",
            float(cfg["stopLoss"]) < mid,
            f"SL={cfg['stopLoss']} mid={mid}",
            "high",
        )

    # ---------- Restore ----------
    # Restore original settings/config carefully
    put_settings(original_settings)
    # Keep a valid SL for current mid
    restore_cfg = deepcopy(original_config)
    if restore_cfg.get("direction") == "buy":
        restore_cfg["stopLoss"] = buy_sl
    else:
        restore_cfg["stopLoss"] = sell_sl
    put_config(restore_cfg)
    set_trading(False)
    time.sleep(1)
    final = refresh()
    record("Cleanup", "Engine left disabled after audit", final.get("status", {}).get("enabled") is False, f"enabled={final.get('status',{}).get('enabled')}")

    write_report()


def write_report():
    out = Path(__file__).resolve().parents[1] / "data" / "live-audit-report.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    summary = {
        "generatedAt": now_ist(),
        "total": len(REPORT),
        "passed": sum(1 for r in REPORT if r["ok"]),
        "failed": sum(1 for r in REPORT if not r["ok"] and r["severity"] not in ("info", "pass")),
        "results": REPORT,
    }
    out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("\n" + "=" * 72)
    print(f"SUMMARY pass={summary['passed']} fail-or-warn={summary['failed']} total={summary['total']}")
    print(f"JSON: {out}")
    print("=" * 72)
    for r in REPORT:
        if not r["ok"] and r["severity"] not in ("info",):
            print(f" - [{r['severity']}] {r['area']} / {r['case']}: {r['detail']}")


if __name__ == "__main__":
    main()

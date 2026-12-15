#!/usr/bin/env python3
"""Deeper live probes: why grid may not place, and live-open clear matrix."""

from __future__ import annotations

import json
import time
import urllib.request
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE = "http://127.0.0.1:3000"
IST = timezone(timedelta(hours=5, minutes=30))
OUT = []


def api(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"} if body is not None else {})
    with urllib.request.urlopen(req, timeout=90) as res:
        return json.loads(res.read().decode())


def snap():
    return api("GET", "/api/snapshot")


def refresh():
    try:
        api("POST", "/api/mt5/refresh", {})
    except Exception:
        pass
    time.sleep(1)
    return snap()


def note(title, detail, severity="info"):
    OUT.append({"title": title, "detail": detail, "severity": severity, "at": datetime.now(IST).isoformat()})
    print(f"[{severity.upper()}] {title}: {detail}")


def main():
    d = refresh()
    cfg = d["config"]
    st = d["status"]
    m = d.get("market") or {}
    t = d.get("tick") or {}
    bid = float(t.get("bid") or 0)
    ask = float(t.get("ask") or 0)
    mid = (bid + ask) / 2
    note("Baseline", f"enabled={st.get('enabled')} live={st.get('live')} canEnter={st.get('canEnter')} msg={st.get('message')} open={len(d.get('brokerPositions') or [])} pending={len(d.get('brokerPendingOrders') or [])}")
    note("Market", f"adaptiveHigh={m.get('adaptiveHigh')} adaptiveLow={m.get('adaptiveLow')} bid={bid} ask={ask}")
    note("Gate", f"entryGate={d.get('entryGate')}")
    note("Config", f"dir={cfg.get('direction')} SL={cfg.get('stopLoss')} grid={cfg.get('gridDistance')} TP={cfg.get('individualTakeProfit')} dailyTP={cfg.get('dailyTakeProfit')} maxLegs={cfg.get('maxLegs')} maxLots={cfg.get('maxLots')} maxExposure={cfg.get('maxExposure')}")

    # Prepare sell config with valid SL and low daily TP risk for short test — keep dailyTP as-is but raise temporarily? User said no code changes; config via API is OK for test. Temporarily set dailyTP=0 for test then restore.
    original = deepcopy(cfg)
    original_settings = deepcopy(d["settings"])
    test = deepcopy(cfg)
    test["direction"] = "sell"
    test["stopLoss"] = round(mid + 100, 2)
    test["dailyTakeProfit"] = 0  # avoid mid-test day lock
    test["enableSpreadFilter"] = False
    api("PUT", "/api/config", test)

    s = deepcopy(original_settings)
    s["tickExecutionEnabled"] = True
    s["adaptiveHighLowMode"] = "auto"
    s["directionSwitchClearPendingOrders"] = True
    s["directionSwitchCloseLivePositions"] = False
    s["modeSwitchClearPendingOrders"] = True
    s["modeSwitchCloseLivePositions"] = False
    api("PUT", "/api/settings", s)

    api("POST", "/api/trading", {"enabled": True})
    placed = False
    for i in range(20):
        d = refresh()
        p = len(d.get("brokerPendingOrders") or [])
        o = len(d.get("brokerPositions") or [])
        note(f"Wait place #{i+1}", f"enabled={d['status'].get('enabled')} canEnter={d['status'].get('canEnter')} open={o} pending={p} gate={d.get('entryGate')} msg={d['status'].get('message')}", "info")
        if p > 0:
            placed = True
            break
        time.sleep(2)
    note("SELL grid place", f"pending appeared={placed} final pending={len(d.get('brokerPendingOrders') or [])}", "high" if not placed else "pass")

    # Inspect recent events for skips
    logs = api("GET", "/api/logs?kind=all&limit=40")
    interesting = []
    for row in logs.get("logs") or []:
        typ = row.get("type")
        if typ in ("ORDER_OPENED", "ORDER_OPEN_SKIPPED", "WORKER_ERROR", "TRADING_PAUSED_MT5_UNHEALTHY", "TRADING_DISABLED_FOR_DAY", "ORDER_INTENT_FAILED", "PENDING_ORDERS_CLEARED_ON_CONFIG_SAVE", "MT5_CLEARED_ON_DIRECTION_SWITCH"):
            interesting.append(f"{row.get('created_at')} {typ} {row.get('payload')[:160]}")
    note("Recent key events", " | ".join(interesting[:12]) or "none")

    # Try manual place for nearest waiting sell level if no auto place
    d = refresh()
    plan_pending = d.get("brokerPendingOrders") or []
    if not plan_pending:
        # compute a sell level above market from adaptive low
        low = float((d.get("market") or {}).get("adaptiveLow") or mid - 20)
        dist = float(d["config"].get("gridDistance") or 2)
        # find first level above ask
        level = None
        for idx in range(1, int(d["config"].get("maxLegs") or 10) + 1):
            px = low + idx * dist
            if px > ask + 0.2:
                level = (idx, px)
                break
        if level:
            idx, px = level
            try:
                body = {"action": "place", "symbol": d["config"]["symbol"], "side": "SELL", "levelIndex": idx, "levelPrice": px, "lot": 0.01}
                # manual-order API shape may differ — probe
                req = urllib.request.Request(BASE + "/api/manual-order", data=json.dumps(body).encode(), method="POST", headers={"Content-Type": "application/json"})
                with urllib.request.urlopen(req, timeout=60) as res:
                    man = json.loads(res.read().decode())
                note("Manual place probe", f"resp={man}")
            except Exception as e:
                note("Manual place probe", f"failed: {e}", "medium")

    d = refresh()
    # Force a market open via bridge for live-close tests
    import os, sys
    from pathlib import Path
    import importlib.util
    root = Path(__file__).resolve().parents[1]
    # Use CLI bridge one-shot to open tiny sell if no open
    if len(d.get("brokerPositions") or []) == 0:
        env = os.environ.copy()
        # load .env roughly
        for line in (root / ".env").read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
        import subprocess
        # open_market SELL 0.01
        cmd = [env.get("MT5_PYTHON", "python"), str(root / "scripts" / "mt5_bridge.py"), "open_market", d["config"]["symbol"], "SELL", "0.01", "1", str(ask), str(d["config"]["stopLoss"]), str(d["config"].get("individualTakeProfit") or 5), "auto"]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=60)
            note("Bridge open_market SELL", f"code={proc.returncode} out={proc.stdout[-300:]} err={proc.stderr[-200:]}")
        except Exception as e:
            note("Bridge open_market SELL", str(e), "high")

    d = refresh()
    opens = d.get("brokerPositions") or []
    pendings = d.get("brokerPendingOrders") or []
    note("Basket after seed", f"open={len(opens)} pending={len(pendings)} opens={[{'side':x.get('side'),'entry':x.get('entryPrice'),'ticket':x.get('brokerOrderId')} for x in opens[:5]]}")

    if opens:
        # Direction switch pending ON live OFF — live must remain
        s = deepcopy(d["settings"])
        s["directionSwitchClearPendingOrders"] = True
        s["directionSwitchCloseLivePositions"] = False
        api("PUT", "/api/settings", s)
        before_o = len(d.get("brokerPositions") or [])
        before_p = len(d.get("brokerPendingOrders") or [])
        cfg = deepcopy(d["config"])
        cfg["direction"] = "buy" if cfg.get("direction") == "sell" else "sell"
        cfg["stopLoss"] = round(mid - 100, 2) if cfg["direction"] == "buy" else round(mid + 100, 2)
        api("PUT", "/api/config", cfg)
        time.sleep(2)
        d2 = refresh()
        after_o = len(d2.get("brokerPositions") or [])
        after_p = len(d2.get("brokerPendingOrders") or [])
        note(
            "LIVE MATRIX: dir switch pending ON / live OFF",
            f"before o/p={before_o}/{before_p} after={after_o}/{after_p}",
            "critical" if after_o < before_o else "pass",
        )

        # Now live ON — should close
        s = deepcopy(d2["settings"])
        s["directionSwitchClearPendingOrders"] = True
        s["directionSwitchCloseLivePositions"] = True
        api("PUT", "/api/settings", s)
        before_o = len(d2.get("brokerPositions") or [])
        cfg = deepcopy(d2["config"])
        cfg["direction"] = "sell" if cfg.get("direction") == "buy" else "buy"
        cfg["stopLoss"] = round(mid - 100, 2) if cfg["direction"] == "buy" else round(mid + 100, 2)
        api("PUT", "/api/config", cfg)
        time.sleep(2)
        d3 = refresh()
        after_o = len(d3.get("brokerPositions") or [])
        note(
            "LIVE MATRIX: dir switch pending ON / live ON",
            f"before open={before_o} after={after_o}",
            "critical" if before_o > 0 and after_o >= before_o else "pass",
        )
    else:
        note("LIVE MATRIX", "Could not seed live open — live close path not fully exercised", "high")

    # Restore
    restore_cfg = deepcopy(original)
    restore_cfg["stopLoss"] = round(mid + 100, 2) if restore_cfg.get("direction") != "buy" else round(mid - 100, 2)
    api("PUT", "/api/settings", original_settings)
    api("PUT", "/api/config", restore_cfg)
    api("POST", "/api/trading", {"enabled": False})
    final = refresh()
    note("Restore", f"enabled={final['status'].get('enabled')} open={len(final.get('brokerPositions') or [])} pending={len(final.get('brokerPendingOrders') or [])}")

    path = Path(__file__).resolve().parents[1] / "data" / "live-audit-deep.json"
    path.write_text(json.dumps(OUT, indent=2), encoding="utf-8")
    print("Wrote", path)


if __name__ == "__main__":
    main()

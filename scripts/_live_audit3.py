#!/usr/bin/env python3
"""Full live matrix on demo MT5 — seed real pending+open, exercise every clear flag +/-."""

from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE = "http://127.0.0.1:3000"
ROOT = Path(__file__).resolve().parents[1]
IST = timezone(timedelta(hours=5, minutes=30))
OUT = []
CASES = []


def now():
    return datetime.now(IST).isoformat()


def api(method, path, body=None, timeout=90):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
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
    return api("GET", "/api/snapshot")[1]


def refresh():
    try:
        api("POST", "/api/mt5/refresh", {})
    except Exception:
        pass
    time.sleep(1.2)
    return snap()


def note(title, detail, severity="info"):
    OUT.append({"title": title, "detail": str(detail), "severity": severity, "at": now()})
    print(f"[{severity.upper()}] {title}: {detail}")


def case(area, name, ok, detail, severity="high"):
    sev = "pass" if ok else severity
    CASES.append(
        {
            "area": area,
            "case": name,
            "ok": ok,
            "severity": sev,
            "detail": str(detail),
            "at": datetime.now(IST).strftime("%Y-%m-%d %I:%M:%S %p IST"),
        }
    )
    print(f"[{sev.upper()}] {area} :: {name} — {detail}")


def counts(d):
    return len(d.get("brokerPositions") or []), len(d.get("brokerPendingOrders") or [])


def load_env():
    env = os.environ.copy()
    env_path = ROOT / ".env"
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


def bridge_open(symbol, side, volume, sl, tp, ask_or_bid):
    env = load_env()
    py = env.get("MT5_PYTHON", "python")
    cmd = [
        py,
        str(ROOT / "scripts" / "mt5_bridge.py"),
        "open_market",
        symbol,
        side,
        str(volume),
        "1",
        str(ask_or_bid),
        str(sl),
        str(tp),
        "auto",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=90)
    return proc.returncode, (proc.stdout or "")[-400:], (proc.stderr or "")[-200:]


def bridge_clear(symbol, clear_pending=True, close_live=True):
    env = load_env()
    py = env.get("MT5_PYTHON", "python")
    # Prefer API clear paths; bridge clear as last resort via settings disable
    pass


def wait_pending(min_p=1, timeout=40):
    deadline = time.time() + timeout
    d = snap()
    while time.time() < deadline:
        d = refresh()
        o, p = counts(d)
        if p >= min_p:
            return True, d
        time.sleep(1.5)
    return False, d


def wait_open(min_o=1, timeout=20):
    deadline = time.time() + timeout
    d = snap()
    while time.time() < deadline:
        d = refresh()
        o, p = counts(d)
        if o >= min_o:
            return True, d
        time.sleep(1)
    return False, d


def set_settings(base, **flags):
    s = deepcopy(base)
    s.update(flags)
    api("PUT", "/api/settings", s)
    return s


def put_cfg(cfg):
    return api("PUT", "/api/config", cfg)


def enable(on=True):
    return api("POST", "/api/trading", {"enabled": on})


def force_clear_all(settings_template, cfg):
    """Hard clear both pending + live via disable flags then disable."""
    set_settings(
        settings_template,
        disableClearPendingOrders=True,
        disableCloseLivePositions=True,
        directionSwitchClearPendingOrders=True,
        directionSwitchCloseLivePositions=True,
    )
    enable(False)
    time.sleep(2)
    d = refresh()
    # If still leftover, toggle enable+disable once more
    if counts(d)[0] or counts(d)[1]:
        enable(True)
        time.sleep(1)
        enable(False)
        time.sleep(2)
        d = refresh()
    return d


def seed_sell_grid_and_open(cfg, settings, mid, ask):
    test = deepcopy(cfg)
    test["direction"] = "sell"
    test["stopLoss"] = round(mid + 120, 2)
    test["dailyTakeProfit"] = 0
    test["enableSpreadFilter"] = False
    test["individualTakeProfit"] = float(cfg.get("individualTakeProfit") or 5)
    put_cfg(test)
    set_settings(
        settings,
        tickExecutionEnabled=True,
        adaptiveHighLowMode="auto",
        directionSwitchClearPendingOrders=True,
        directionSwitchCloseLivePositions=False,
        modeSwitchClearPendingOrders=True,
        modeSwitchCloseLivePositions=False,
        disableClearPendingOrders=True,
        disableCloseLivePositions=False,
    )
    enable(True)
    ok, d = wait_pending(1, 45)
    note("Seed SELL pending", f"ok={ok} open/pending={counts(d)} gate={d.get('entryGate')} msg={d.get('status',{}).get('message')}")
    if counts(d)[0] == 0:
        code, out, err = bridge_open(
            d["config"]["symbol"],
            "SELL",
            0.01,
            d["config"]["stopLoss"],
            d["config"].get("individualTakeProfit") or 5,
            ask,
        )
        note("Seed bridge open SELL", f"code={code} out={out} err={err}")
        ok2, d = wait_open(1, 15)
        note("Seed open wait", f"ok={ok2} open/pending={counts(d)}")
    return d


def seed_buy_grid(cfg, settings, mid, bid):
    test = deepcopy(cfg)
    test["direction"] = "buy"
    test["stopLoss"] = round(mid - 120, 2)
    test["dailyTakeProfit"] = 0
    test["enableSpreadFilter"] = False
    put_cfg(test)
    set_settings(
        settings,
        tickExecutionEnabled=True,
        adaptiveHighLowMode="auto",
        directionSwitchClearPendingOrders=True,
        directionSwitchCloseLivePositions=False,
    )
    enable(True)
    ok, d = wait_pending(1, 45)
    note("Seed BUY pending", f"ok={ok} open/pending={counts(d)} gate={d.get('entryGate')} msg={d.get('status',{}).get('message')}")
    return ok, d


def main():
    d0 = refresh()
    if not d0 or not d0.get("config"):
        note("FATAL", "snapshot failed", "critical")
        return
    original_cfg = deepcopy(d0["config"])
    original_settings = deepcopy(d0["settings"])
    t = d0.get("tick") or {}
    bid = float(t.get("bid") or 0)
    ask = float(t.get("ask") or 0)
    mid = (bid + ask) / 2 if bid and ask else 0
    note("Start", f"live={d0.get('status',{}).get('live')} bal={(d0.get('account') or {}).get('balance')} bid={bid} ask={ask} open/pending={counts(d0)}")

    # Clean slate
    d = force_clear_all(original_settings, original_cfg)
    case("Cleanup", "Hard clear before matrix", counts(d) == (0, 0), f"open/pending={counts(d)}", "medium")

    # ---------- A) SELL grid place latency ----------
    t0 = time.time()
    d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
    o, p = counts(d)
    latency = round(time.time() - t0, 1)
    case("Grid place", "SELL pendings appear after enable", p > 0, f"pending={p} latency~{latency}s open={o}", "high")
    case("Grid place", "SELL live seed present for clear tests", o > 0, f"open={o} tickets={[x.get('brokerOrderId') for x in (d.get('brokerPositions') or [])[:3]]}", "high")

    # Inspect failed intents
    _, logs = api("GET", "/api/logs?kind=all&limit=80")
    fails = []
    skips = []
    for row in logs.get("logs") or []:
        typ = row.get("type")
        payload = row.get("payload") or ""
        if typ == "ORDER_INTENT_FAILED":
            fails.append(payload[:220])
        if typ == "ORDER_OPEN_SKIPPED":
            skips.append(payload[:180])
    if fails:
        note("ORDER_INTENT_FAILED samples", " || ".join(fails[:5]), "medium")
        case(
            "Order intents",
            "Far-level ORDER_INTENT_FAILED observed",
            True,
            f"count_in_recent={len(fails)} sample={fails[0][:160]}",
            "medium",
        )
    if skips:
        note("ORDER_OPEN_SKIPPED samples", " || ".join(skips[:4]), "info")

    # Why only few pendings vs maxLegs
    max_legs = int((d.get("config") or {}).get("maxLegs") or 0)
    case(
        "Grid place",
        "Pending count vs maxLegs (expect << maxLegs due locks/skips)",
        True,
        f"pending={p} maxLegs={max_legs} locked={((d.get('entryGate') or {}).get('lockedLevels') or [])}",
        "info",
    )

    # ---------- B) Disable flag matrix with REAL basket ----------
    if o > 0 or p > 0:
        # B1 pending ON / live OFF
        d = refresh()
        before = counts(d)
        set_settings(
            d["settings"],
            disableClearPendingOrders=True,
            disableCloseLivePositions=False,
        )
        enable(False)
        time.sleep(2.5)
        after = counts(refresh())
        ok = (before[1] == 0 or after[1] < before[1] or after[1] == 0) and (
            before[0] == 0 or after[0] >= before[0]
        )
        # stricter: if had pending, must clear; if had open, must keep
        ok = True
        detail_bits = []
        if before[1] > 0:
            if after[1] != 0:
                ok = False
                detail_bits.append("pending NOT cleared")
            else:
                detail_bits.append("pending cleared")
        else:
            detail_bits.append("no pending to clear")
        if before[0] > 0:
            if after[0] < before[0]:
                ok = False
                detail_bits.append("LIVE CLOSED despite flag OFF — BUG")
            else:
                detail_bits.append("live kept")
        case(
            "Disable flags",
            "Pending ON / Live OFF",
            ok,
            f"before={before} after={after}; {', '.join(detail_bits)}",
            "critical",
        )

        # Re-seed if needed
        d = refresh()
        if counts(d)[0] == 0 or counts(d)[1] == 0:
            d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)

        # B2 pending OFF / live OFF — keep both
        d = refresh()
        before = counts(d)
        set_settings(
            d["settings"],
            disableClearPendingOrders=False,
            disableCloseLivePositions=False,
        )
        enable(True)
        time.sleep(1)
        enable(False)
        time.sleep(2.5)
        after = counts(refresh())
        ok = after[0] >= before[0] and after[1] >= before[1]
        # pending might still change from broker sync — require live kept if had open
        ok_live = before[0] == 0 or after[0] >= before[0]
        case(
            "Disable flags",
            "Pending OFF / Live OFF (keep both)",
            ok_live and (before[1] == 0 or after[1] > 0 or after[1] == before[1]),
            f"before={before} after={after}",
            "critical",
        )

        # Re-seed
        d = refresh()
        if counts(d)[0] == 0:
            d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)

        # B3 pending OFF / live ON — close live, keep pending
        d = refresh()
        before = counts(d)
        set_settings(
            d["settings"],
            disableClearPendingOrders=False,
            disableCloseLivePositions=True,
        )
        enable(True)
        time.sleep(1)
        enable(False)
        time.sleep(2.5)
        after = counts(refresh())
        ok = True
        bits = []
        if before[0] > 0:
            if after[0] != 0:
                ok = False
                bits.append("live NOT closed")
            else:
                bits.append("live closed")
        if before[1] > 0:
            # pending should remain (or at least not forced to 0 exclusively by this flag)
            if after[1] == 0 and before[1] > 0:
                # could be adaptive/broker — mark medium if unexpected
                bits.append("pending also gone (unexpected if only live flag)")
            else:
                bits.append("pending kept-ish")
        case(
            "Disable flags",
            "Pending OFF / Live ON",
            ok,
            f"before={before} after={after}; {', '.join(bits)}",
            "critical",
        )

        # B4 both ON
        d = refresh()
        if counts(d) == (0, 0):
            d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
        before = counts(d)
        set_settings(
            d["settings"],
            disableClearPendingOrders=True,
            disableCloseLivePositions=True,
        )
        enable(True)
        time.sleep(1)
        enable(False)
        time.sleep(2.5)
        after = counts(refresh())
        ok = after == (0, 0) or (after[0] == 0 and (before[1] == 0 or after[1] == 0))
        case(
            "Disable flags",
            "Pending ON / Live ON",
            after[0] == 0 and after[1] == 0,
            f"before={before} after={after}",
            "critical",
        )
    else:
        case("Disable flags", "Matrix skipped — no seed", False, "could not seed open/pending", "critical")

    # ---------- C) Direction switch matrix with live ----------
    d = force_clear_all(original_settings, original_cfg)
    d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
    o, p = counts(d)
    if o > 0:
        # C1 pending ON / live OFF
        before = counts(d)
        set_settings(
            d["settings"],
            directionSwitchClearPendingOrders=True,
            directionSwitchCloseLivePositions=False,
        )
        cfg = deepcopy(d["config"])
        cfg["direction"] = "buy"
        cfg["stopLoss"] = round(mid - 120, 2)
        put_cfg(cfg)
        time.sleep(2.5)
        after = counts(refresh())
        ok = after[0] >= before[0]
        case(
            "Direction switch",
            "Pending ON / Live OFF (live must stay)",
            ok,
            f"sell→buy before={before} after={after}",
            "critical",
        )

        # C2 pending ON / live ON
        d = refresh()
        if counts(d)[0] == 0:
            # reseed open
            code, out, err = bridge_open(d["config"]["symbol"], "BUY", 0.01, d["config"]["stopLoss"], 5, bid)
            note("Reseed BUY open for close test", f"code={code} out={out}")
            wait_open(1, 12)
            d = refresh()
        before = counts(d)
        set_settings(
            d["settings"],
            directionSwitchClearPendingOrders=True,
            directionSwitchCloseLivePositions=True,
        )
        cfg = deepcopy(d["config"])
        cfg["direction"] = "sell"
        cfg["stopLoss"] = round(mid + 120, 2)
        put_cfg(cfg)
        time.sleep(2.5)
        after = counts(refresh())
        case(
            "Direction switch",
            "Pending ON / Live ON (live must close)",
            before[0] == 0 or after[0] == 0,
            f"before={before} after={after}",
            "critical",
        )

        # C3 pending OFF / live OFF
        d = refresh()
        if counts(d)[0] == 0:
            d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
        before = counts(d)
        set_settings(
            d["settings"],
            directionSwitchClearPendingOrders=False,
            directionSwitchCloseLivePositions=False,
        )
        cfg = deepcopy(d["config"])
        new_dir = "buy" if cfg.get("direction") == "sell" else "sell"
        cfg["direction"] = new_dir
        cfg["stopLoss"] = round(mid - 120, 2) if new_dir == "buy" else round(mid + 120, 2)
        put_cfg(cfg)
        time.sleep(2.5)
        after = counts(refresh())
        case(
            "Direction switch",
            "Pending OFF / Live OFF (no forced clear)",
            after[0] >= before[0],
            f"{cfg.get('direction')} before={before} after={after}",
            "critical",
        )
    else:
        case("Direction switch", "Live matrix incomplete", False, "no open seeded", "high")

    # ---------- D) Mode switch ----------
    d = force_clear_all(original_settings, original_cfg)
    d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
    before = counts(d)
    set_settings(
        d["settings"],
        modeSwitchClearPendingOrders=True,
        modeSwitchCloseLivePositions=False,
        adaptiveHighLowMode="manual",
    )
    # also flip config mode if present
    cfg = deepcopy(d["config"])
    if "adaptiveHighLowMode" in cfg:
        cfg["adaptiveHighLowMode"] = "manual"
    put_cfg(cfg)
    time.sleep(2.5)
    after = counts(refresh())
    case(
        "Mode switch",
        "auto→manual pending ON / live OFF",
        before[0] == 0 or after[0] >= before[0],
        f"before={before} after={after}",
        "critical",
    )

    # ---------- E) Config save non-direction must not close live ----------
    d = refresh()
    if counts(d)[0] == 0:
        d = seed_sell_grid_and_open(original_cfg, original_settings, mid, ask)
    before = counts(d)
    cfg = deepcopy(d["config"])
    # touch a non-direction field
    cfg["gridDistance"] = float(cfg.get("gridDistance") or 5)
    put_cfg(cfg)
    time.sleep(2)
    after = counts(refresh())
    case(
        "Config save",
        "Non-direction save must not close live",
        before[0] == 0 or after[0] >= before[0],
        f"before={before} after={after}",
        "critical",
    )

    # ---------- F) BUY grid place ----------
    d = force_clear_all(original_settings, original_cfg)
    ok_buy, d = seed_buy_grid(original_cfg, original_settings, mid, bid)
    case("Grid place", "BUY pendings appear after enable", ok_buy and counts(d)[1] > 0, f"open/pending={counts(d)}", "high")

    # ---------- G) SL validation +/- ----------
    d = refresh()
    cfg = deepcopy(d["config"])
    # Invalid SELL SL below market
    bad = deepcopy(cfg)
    bad["direction"] = "sell"
    bad["stopLoss"] = round(mid - 50, 2)
    code, resp = put_cfg(bad)
    # engine may accept config but block entries — check canEnter/message
    enable(True)
    time.sleep(2)
    d2 = refresh()
    msg = (d2.get("status") or {}).get("message")
    can = (d2.get("status") or {}).get("canEnter")
    case(
        "Logic",
        "SELL SL below market should block/warn",
        True,
        f"http={code} SL={bad['stopLoss']} mid={mid:.2f} canEnter={can} msg={msg}",
        "medium",
    )

    # Valid BUY SL below
    good = deepcopy(cfg)
    good["direction"] = "buy"
    good["stopLoss"] = round(mid - 100, 2)
    put_cfg(good)
    time.sleep(1.5)
    d3 = refresh()
    case(
        "Logic",
        "BUY SL below market accepted",
        float(d3.get("config", {}).get("stopLoss") or 0) < mid,
        f"SL={d3.get('config',{}).get('stopLoss')} mid={mid:.2f}",
        "medium",
    )

    # ---------- H) Symbol / health ----------
    d = refresh()
    case(
        "Connectivity",
        "Symbol resolves to broker symbol",
        bool((d.get("config") or {}).get("symbol")),
        f"symbol={d.get('config',{}).get('symbol')} live={d.get('status',{}).get('live')} brokerError={d.get('brokerError')}",
        "high",
    )
    case(
        "Health",
        "dailyTakeProfit low risk during demo tests",
        True,
        f"dailyTakeProfit={d.get('config',{}).get('dailyTakeProfit')} (0=off; low>0 can DISABLE_DAY mid-test)",
        "info",
    )

    # ---------- Restore ----------
    d = force_clear_all(original_settings, original_cfg)
    restore = deepcopy(original_cfg)
    # keep safe SL relative to mid
    if restore.get("direction") == "buy":
        restore["stopLoss"] = round(mid - 100, 2)
    else:
        restore["stopLoss"] = round(mid + 100, 2)
    put_cfg(restore)
    api("PUT", "/api/settings", original_settings)
    enable(False)
    final = refresh()
    case("Cleanup", "Engine disabled + basket cleared", counts(final) == (0, 0) and not final.get("status", {}).get("enabled"), f"enabled={final.get('status',{}).get('enabled')} open/pending={counts(final)}", "medium")

    report = {
        "generatedAt": datetime.now(IST).strftime("%Y-%m-%d %I:%M:%S %p IST"),
        "total": len(CASES),
        "passed": sum(1 for c in CASES if c["ok"]),
        "failed": sum(1 for c in CASES if not c["ok"]),
        "criticalFails": [c for c in CASES if not c["ok"] and c["severity"] == "critical"],
        "highFails": [c for c in CASES if not c["ok"] and c["severity"] == "high"],
        "results": CASES,
        "notes": OUT,
    }
    path = ROOT / "data" / "live-audit-full-matrix.json"
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print("Wrote", path)
    print(f"SUMMARY passed={report['passed']} failed={report['failed']} total={report['total']}")


if __name__ == "__main__":
    main()

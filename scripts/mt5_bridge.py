import json
import os
import sys
from datetime import datetime, timezone, timedelta

try:
    import MetaTrader5 as mt5
except Exception as exc:
    print(json.dumps({"ok": False, "error": f"MetaTrader5 Python package missing: {exc}"}))
    sys.exit(2)


MAGIC = int(os.getenv("MT5_MAGIC", "250601"))
DEVIATION = int(os.getenv("MT5_DEVIATION", "20"))
IST_OFFSET_MINUTES = int(os.getenv("TRADING_TIMEZONE_OFFSET_MINUTES", "330"))
PRICE_MATCH_TOLERANCE = float(os.getenv("MT5_PRICE_MATCH_TOLERANCE", "0.05"))


class PendingLevelReached(RuntimeError):
    def __init__(self, symbol, side, level_price, market_price):
        super().__init__(f"{side} level already reached: level={level_price}, market={market_price}")
        self.symbol = symbol
        self.side = side
        self.level_price = level_price
        self.market_price = market_price


def fail(message, code=1):
    print(json.dumps({"ok": False, "error": message}))
    sys.exit(code)


ALGO_OFF_RETCODE = getattr(mt5, "TRADE_RETCODE_CLIENT_DISABLES_AT", 10027)
TRADE_DISABLED_RETCODE = getattr(mt5, "TRADE_RETCODE_TRADE_DISABLED", 10017)


def check_trade_blocked(result):
    """Turn MT5 'trading disabled' retcodes into a clear, actionable message."""
    code = getattr(result, "retcode", None)
    if code == ALGO_OFF_RETCODE:
        raise RuntimeError("MT5 Algo is OFF — bot is trying to send order")
    if code == TRADE_DISABLED_RETCODE:
        raise RuntimeError(
            "Broker/account is symbol par trading disable kar raha hai (MT5 retcode 10017). "
            "MT5 me symbol/account ki trading permission check karein."
        )


def init():
    terminal = os.getenv("MT5_TERMINAL_PATH") or None
    ok = mt5.initialize(path=terminal) if terminal else mt5.initialize()
    if not ok:
        fail(f"MT5 initialize failed: {mt5.last_error()}")

    login = os.getenv("MT5_LOGIN")
    password = os.getenv("MT5_PASSWORD")
    server = os.getenv("MT5_SERVER")
    if login and password and server:
        if not mt5.login(int(login), password=password, server=server):
            fail(f"MT5 login failed: {mt5.last_error()}")


def ensure_live_enabled():
    if os.getenv("LIVE_TRADING_ENABLED", "false").lower() != "true":
        raise RuntimeError("LIVE_TRADING_ENABLED must be true before broker orders are sent")


# Per-process cache only. Never rewrite strategy config symbol — account/broker
# changes can rename gold symbols; aliases + fuzzy match keep that safe.
_last_resolved = {}


def normalize_symbol_key(symbol):
    return str(symbol or "").upper().replace(".", "").replace("#", "").replace(" ", "")


def symbols_same_family(left, right):
    a = normalize_symbol_key(left)
    b = normalize_symbol_key(right)
    if not a or not b:
        return False
    if a == b:
        return True
    return (len(a) >= 4 and len(b) >= 4 and (a.startswith(b) or b.startswith(a)))


def symbol_name_variants(symbol):
    raw = str(symbol or "").strip()
    if not raw:
        return []
    variants = [raw]
    if raw.endswith("#"):
        variants.append(raw[:-1])
    else:
        variants.append(f"{raw}#")
    if raw.endswith("."):
        variants.append(raw[:-1])
    elif "." in raw and not raw.endswith("#"):
        variants.append(f"{raw}.")
    seen = set()
    return [name for name in variants if name and not (name in seen or seen.add(name))]


def is_gold_symbol_name(name):
    compact = normalize_symbol_key(name)
    return (
        compact.startswith("XAUUSD")
        or compact.startswith("GAUUSD")
        or compact.startswith("GOLDI")
        or compact.startswith("GOLD")
        or compact in ("GOLD", "XAU")
    )


def symbol_candidates(symbol):
    """Configured broker name first; gold aliases only after exact/family variants."""
    raw = str(symbol or "").strip()
    default_aliases = "GOLD.i#,GAUUSD.i#,XAUUSD,XAUUSDm,XAUUSD.,GOLDm"
    aliases = [s.strip() for s in os.getenv("MT5_SYMBOL_ALIASES", default_aliases).split(",") if s.strip()]
    cached = _last_resolved.get(raw)
    values = []
    # 1) Exact configured name + close variants (GOLD.i / GOLD.i#)
    values.extend(symbol_name_variants(raw))
    # 2) Cache only if same family as request
    if cached and symbols_same_family(cached, raw):
        values.append(cached)
    # 3) Same-family aliases next
    for alias in aliases:
        if symbols_same_family(alias, raw):
            values.append(alias)
    # 4) Broader gold aliases last (auto-detect) — never before exact broker name
    for alias in aliases:
        values.append(alias)
    seen = set()
    return [s for s in values if s and not (s in seen or seen.add(s))]


def resolve_symbol(symbol):
    tried = []
    for candidate in symbol_candidates(symbol):
        tried.append(candidate)
        info = mt5.symbol_info(candidate)
        if info:
            if not info.visible:
                mt5.symbol_select(candidate, True)
            _last_resolved[symbol] = candidate
            return candidate

    all_symbols = mt5.symbols_get()
    symbol_count = len(all_symbols or [])
    needle = normalize_symbol_key(symbol)

    # Exact compact match (GOLD.i stays GOLD.i when present).
    for item in all_symbols or []:
        if normalize_symbol_key(item.name) == needle:
            mt5.symbol_select(item.name, True)
            _last_resolved[symbol] = item.name
            return item.name

    # Tight family match from configured name (GOLD.i <-> GOLD.i#).
    if len(needle) >= 4:
        for item in all_symbols or []:
            compact = normalize_symbol_key(item.name)
            if len(compact) >= 4 and (compact.startswith(needle) or needle.startswith(compact)):
                mt5.symbol_select(item.name, True)
                _last_resolved[symbol] = item.name
                return item.name

    # Last resort auto: any gold CFD in Market Watch (old behavior), after exact failed.
    for item in all_symbols or []:
        if is_gold_symbol_name(item.name):
            mt5.symbol_select(item.name, True)
            _last_resolved[symbol] = item.name
            return item.name

    tried_text = ", ".join(tried) if tried else "(none)"
    if symbol_count == 0:
        raise RuntimeError(
            f"Symbol resolve failed for '{symbol}'. MT5 returned 0 symbols (terminal disconnected/not ready?). Tried: {tried_text}"
        )
    raise RuntimeError(
        f"Symbol resolve failed for '{symbol}'. Tried: {tried_text}. MT5 has {symbol_count} symbols — add gold symbol to Market Watch or check login."
    )


def filling_mode(symbol):
    requested = os.getenv("MT5_FILLING_MODE", "auto").upper()
    if requested == "FOK":
        return mt5.ORDER_FILLING_FOK
    if requested == "RETURN":
        return mt5.ORDER_FILLING_RETURN
    return mt5.ORDER_FILLING_IOC


def filling_modes(symbol):
    requested = os.getenv("MT5_FILLING_MODE", "auto").upper()
    if requested != "AUTO":
        return [filling_mode(symbol)]
    info = mt5.symbol_info(symbol)
    mask = getattr(info, "filling_mode", 0) if info is not None else 0
    modes = []
    if mask & 2:  # SYMBOL_FILLING_IOC
        modes.append(mt5.ORDER_FILLING_IOC)
    if mask & 1:  # SYMBOL_FILLING_FOK
        modes.append(mt5.ORDER_FILLING_FOK)
    if modes:
        return modes
    return [mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_RETURN]


def deal_price(symbol, side):
    tick_info = mt5.symbol_info_tick(symbol)
    if tick_info is None:
        raise RuntimeError(f"No tick for {symbol}: {mt5.last_error()}")
    return tick_info.ask if side == "BUY" else tick_info.bid


def parse_positive(value, name):
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise RuntimeError(f"{name} is required before broker orders are sent")
    if number <= 0:
        raise RuntimeError(f"{name} must be greater than 0 before broker orders are sent")
    return number


def normalize_price(symbol, price):
    info = mt5.symbol_info(symbol)
    digits = info.digits if info and info.digits is not None else 2
    return round(float(price), digits)


def take_profit_distance(value, entry_price):
    text = str(value).strip()
    if text.endswith("%"):
        return float(entry_price) * parse_positive(text[:-1], "Take profit percentage") / 100
    return parse_positive(value, "Take profit")


def protective_prices(symbol, side, entry_price, stop_loss, take_profit_points):
    sl = normalize_price(symbol, stop_loss)
    tp_distance = take_profit_distance(take_profit_points, entry_price)
    tp = normalize_price(symbol, entry_price + tp_distance if side == "BUY" else entry_price - tp_distance)

    if side == "BUY" and sl >= entry_price:
        raise RuntimeError(f"BUY stop loss must be below market price: sl={sl}, price={entry_price}")
    if side == "SELL" and sl <= entry_price:
        raise RuntimeError(f"SELL stop loss must be above market price: sl={sl}, price={entry_price}")
    if side == "BUY" and tp <= entry_price:
        raise RuntimeError(f"BUY target must be above market price: tp={tp}, price={entry_price}")
    if side == "SELL" and tp >= entry_price:
        raise RuntimeError(f"SELL target must be below market price: tp={tp}, price={entry_price}")

    return sl, tp


def send_market_deal(symbol, side, volume, comment, position=None, stop_loss=None, take_profit_points=None):
    normalized_volume = normalize_volume(symbol, volume)
    is_open = position is None
    if is_open:
        stop_loss = parse_positive(stop_loss, "Stop loss")
        take_profit_distance(take_profit_points, 1)
    last_error = None
    for _attempt in range(3):
        for fill_mode in filling_modes(symbol):
            price = deal_price(symbol, side)
            request = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": symbol,
                "volume": normalized_volume,
                "type": order_type(side),
                "price": price,
                "deviation": DEVIATION,
                "magic": MAGIC,
                "comment": comment,
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": fill_mode,
            }
            if is_open:
                sl, tp = protective_prices(symbol, side, price, stop_loss, take_profit_points)
                request["sl"] = sl
                request["tp"] = tp
            if position is not None:
                request["position"] = position

            result = mt5.order_send(request)
            check_trade_blocked(result)
            if result is not None and result.retcode == mt5.TRADE_RETCODE_DONE:
                return result
            last_error = f"{result} / {mt5.last_error()}"
    raise RuntimeError(f"Market order failed after retries: {last_error}")


def normalize_volume(symbol, volume):
    info = mt5.symbol_info(symbol)
    if info is None:
        raise RuntimeError(f"Symbol info missing: {symbol}")
    step = info.volume_step or 0.01
    min_volume = info.volume_min or step
    max_volume = info.volume_max or volume
    normalized = round(round(float(volume) / step) * step, 8)
    return max(min_volume, min(normalized, max_volume))


def tick(symbol):
    real_symbol = resolve_symbol(symbol)
    info = mt5.symbol_info_tick(real_symbol)
    if info is None:
        raise RuntimeError(f"No tick for {real_symbol}: {mt5.last_error()}")
    return {
        "symbol": real_symbol,
        "bid": info.bid,
        "ask": info.ask,
        "last": info.last or (info.bid + info.ask) / 2,
        "time": datetime.fromtimestamp(info.time, timezone.utc).isoformat()
    }


def account():
    info = mt5.account_info()
    if info is None:
        raise RuntimeError(f"No account info: {mt5.last_error()}")
    return {
        "balance": info.balance,
        "equity": info.equity,
        # Engine-scoped only (strategy MAGIC). Manual / foreign-magic opens
        # must not move Max Profit Day / Basket PnL.
        "floatingPnl": strategy_floating_pnl(),
        "dailyRealizedPnl": daily_realized_pnl()
    }


def strategy_floating_pnl():
    """Open P/L for this strategy magic only (profit + swap + commission)."""
    positions = mt5.positions_get()
    if positions is None:
        return 0.0
    total = 0.0
    for pos in positions:
        if getattr(pos, "magic", 0) != MAGIC:
            continue
        total += float(getattr(pos, "profit", 0) or 0)
        total += float(getattr(pos, "swap", 0) or 0)
        total += float(getattr(pos, "commission", 0) or 0)
    return total


def daily_realized_pnl():
    """Sum today's closed deal P/L for positions opened today (IST trading day) for this strategy magic."""
    _day, start_utc, now_utc = ist_day_bounds()
    deals = mt5.history_deals_get(start_utc, now_utc)
    if deals is None:
        return 0.0
    skip_types = {
        getattr(mt5, "DEAL_TYPE_BALANCE", 2),
        getattr(mt5, "DEAL_TYPE_CREDIT", 3),
        getattr(mt5, "DEAL_TYPE_CHARGE", 4),
        getattr(mt5, "DEAL_TYPE_CORRECTION", 5),
        getattr(mt5, "DEAL_TYPE_BONUS", 6),
    }
    entry_in_types = {
        getattr(mt5, "DEAL_ENTRY_IN", 0),
        getattr(mt5, "DEAL_ENTRY_INOUT", 2),
    }
    today_opened_positions = {
        getattr(deal, "position_id", 0)
        for deal in deals
        if getattr(deal, "magic", 0) == MAGIC
        and getattr(deal, "entry", None) in entry_in_types
        and getattr(deal, "position_id", 0) > 0
    }
    total = 0.0
    for deal in deals:
        if getattr(deal, "magic", 0) != MAGIC:
            continue
        if getattr(deal, "type", None) in skip_types:
            continue
        if getattr(deal, "position_id", 0) not in today_opened_positions:
            continue
        total += float(getattr(deal, "profit", 0) or 0)
        total += float(getattr(deal, "swap", 0) or 0)
        total += float(getattr(deal, "commission", 0) or 0)
    return total


def ist_day_bounds():
    now_utc = datetime.now(timezone.utc)
    shifted = now_utc + timedelta(minutes=IST_OFFSET_MINUTES)
    start_shifted = datetime(shifted.year, shifted.month, shifted.day, tzinfo=timezone.utc)
    start_utc = start_shifted - timedelta(minutes=IST_OFFSET_MINUTES)
    return shifted.date().isoformat(), start_utc, now_utc


def day_range(symbol):
    real_symbol = resolve_symbol(symbol)
    rates = mt5.copy_rates_from_pos(real_symbol, mt5.TIMEFRAME_D1, 0, 2)
    if rates is None or len(rates) == 0:
        raise RuntimeError(f"No D1 candle for {real_symbol}: {mt5.last_error()}")
    row = rates[-1]
    previous = rates[-2] if len(rates) >= 2 else None
    day_open = float(row["open"])
    day_high = float(row["high"])
    day_low = float(row["low"])
    if day_open <= 0 or day_high <= 0 or day_low <= 0 or day_high < day_low:
        raise RuntimeError(f"Invalid D1 candle for {real_symbol}: open={day_open}, high={day_high}, low={day_low}")
    day = datetime.fromtimestamp(int(row["time"]), timezone.utc).date().isoformat()
    return {
        "adaptiveHigh": day_high,
        "adaptiveLow": day_low,
        "todayHigh": day_high,
        "todayLow": day_low,
        "previousDayHigh": float(previous["high"]) if previous is not None else None,
        "previousDayLow": float(previous["low"]) if previous is not None else None,
        "brokerDay": day,
        "dayOpen": day_open,
        "day": day
    }


def order_type(side):
    return mt5.ORDER_TYPE_BUY if side == "BUY" else mt5.ORDER_TYPE_SELL


def pending_order_type(side, kind="LIMIT"):
    if str(kind).upper() == "STOP":
        return mt5.ORDER_TYPE_BUY_STOP if side == "BUY" else mt5.ORDER_TYPE_SELL_STOP
    return mt5.ORDER_TYPE_BUY_LIMIT if side == "BUY" else mt5.ORDER_TYPE_SELL_LIMIT


def pending_is_waiting(side, level_price, market_price):
    return (side == "BUY" and level_price < market_price) or (side == "SELL" and level_price > market_price)


def skipped_reached_level(symbol, side, level_price, market_price):
    return {
        "ok": True,
        "skipped": True,
        "reason": f"{side} level already reached: level={level_price}, market={market_price}",
        "price": level_price,
        "symbol": symbol
    }


def mode_code(strategy_mode):
    text = str(strategy_mode or "").strip().lower()
    if text == "auto":
        return "a"
    if text == "manual":
        return "m"
    return ""


def level_comment(side, level_index, strategy_mode=None):
    if not level_index:
        return "ag-grid"
    side_code = "B" if side == "BUY" else "S"
    code = mode_code(strategy_mode)
    if code:
        return f"ag-{code}-{side_code}-{level_index}"
    return f"ag-{side_code}-{level_index}"


def legacy_comment(side):
    return f"adaptive-grid-{side}"[:15]


def comment_matches(comment, side, level_index, strategy_mode=None, include_mode_legacy=False):
    expected = level_comment(side, level_index, strategy_mode)
    if comment == expected:
        return True
    if include_mode_legacy and comment == level_comment(side, level_index):
        return True
    return comment == legacy_comment(side)


def price_matches(left, right):
    return abs(float(left) - float(right)) <= PRICE_MATCH_TOLERANCE


def read_positions(symbol):
    rows = mt5.positions_get(symbol=symbol)
    if rows is None:
        raise RuntimeError(f"Could not read positions: {mt5.last_error()}")
    return rows


def read_pending_orders(symbol):
    rows = mt5.orders_get(symbol=symbol)
    if rows is None:
        raise RuntimeError(f"Could not read pending orders: {mt5.last_error()}")
    return rows


def existing_position(symbol, side, comment, level_price):
    for pos in read_positions(symbol):
        if pos.magic != MAGIC or position_side(pos) != side:
            continue
        if pos.comment not in (comment, legacy_comment(side)):
            continue
        if level_price is None or price_matches(pos.price_open, level_price):
            return pos
        # Compare the requested level with the original order, not its slipped fill.
        identifier = getattr(pos, "identifier", pos.ticket)
        history = mt5.history_orders_get(ticket=identifier)
        if history is None:
            raise RuntimeError(f"Could not verify original order {identifier}: {mt5.last_error()}")
        if not history:
            raise RuntimeError(f"Original order {identifier} unavailable; duplicate check cannot complete")
        if any(order.symbol == symbol and order.magic == MAGIC and price_matches(order.price_open, level_price) for order in history):
            return pos
    return None


def existing_pending_order(symbol, side, comment, level_price=None):
    orders = [
        order
        for order in read_pending_orders(symbol)
        if order.magic == MAGIC and pending_order_side(order) == side
    ]
    if level_price is not None:
        for order in orders:
            if order.comment == comment and price_matches(order.price_open, level_price):
                return order
        for order in orders:
            if price_matches(order.price_open, level_price):
                return order
    for order in orders:
        if order.comment == comment:
            return order
    for order in orders:
        if order.comment == legacy_comment(side):
            return order
    return None


def pending_order_side(order):
    return "BUY" if order.type in (mt5.ORDER_TYPE_BUY_LIMIT, mt5.ORDER_TYPE_BUY_STOP, mt5.ORDER_TYPE_BUY_STOP_LIMIT) else "SELL"


def position_side(position):
    return "BUY" if position.type == mt5.POSITION_TYPE_BUY else "SELL"


def cancel_pending_order(order):
    # Ticket-only first (fast). Then retry with the order's own broker symbol.
    ticket = int(order.ticket)
    order_symbol = str(getattr(order, "symbol", "") or "")
    attempts = [{"action": mt5.TRADE_ACTION_REMOVE, "order": ticket}]
    if order_symbol:
        attempts.append({
            "action": mt5.TRADE_ACTION_REMOVE,
            "order": ticket,
            "symbol": order_symbol,
            "magic": MAGIC,
            "comment": "adaptive-grid-cancel",
        })

    last = None
    for request in attempts:
        result = mt5.order_send(request)
        last = result
        if result is not None and result.retcode == mt5.TRADE_RETCODE_DONE:
            return result
        # Already gone / filled / cancelled — treat as success for bulk clear.
        if result is not None and result.retcode in {
            getattr(mt5, "TRADE_RETCODE_INVALID", -1),
            getattr(mt5, "TRADE_RETCODE_DONE_PARTIAL", -1),
        }:
            remaining = mt5.orders_get(ticket=ticket)
            if remaining is None or len(remaining) == 0:
                return result
    remaining = mt5.orders_get(ticket=ticket)
    if remaining is None or len(remaining) == 0:
        return last if last is not None else type("R", (), {"order": ticket, "retcode": mt5.TRADE_RETCODE_DONE})()
    raise RuntimeError(f"Pending cancel failed: {last} / {mt5.last_error()}")


def cancel_pending_ticket(symbol, ticket):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    for order in read_pending_orders(real_symbol):
        if str(order.ticket) == str(ticket) and order.magic == MAGIC:
            cancel_pending_order(order)
            return {"ok": True, "brokerOrderId": str(order.ticket)}
    # It may have filled since the snapshot. Do not close the live position.
    return {"ok": True, "skipped": True, "reason": "Pending ticket no longer exists"}


def send_pending_limit(symbol, side, volume, level_price, comment, stop_loss, take_profit_points, pending_kind="LIMIT"):
    normalized_volume = normalize_volume(symbol, volume)
    price = normalize_price(symbol, parse_positive(level_price, "Level price"))
    current_price = deal_price(symbol, side)
    is_limit = str(pending_kind).upper() == "LIMIT"
    if is_limit != pending_is_waiting(side, price, current_price):
        raise PendingLevelReached(symbol, side, price, current_price)
    sl = parse_positive(stop_loss, "Stop loss")
    take_profit_distance(take_profit_points, 1)
    sl, tp = protective_prices(symbol, side, price, sl, take_profit_points)

    request = {
        "action": mt5.TRADE_ACTION_PENDING,
        "symbol": symbol,
        "volume": normalized_volume,
        "type": pending_order_type(side, pending_kind),
        "price": price,
        "sl": sl,
        "tp": tp,
        "deviation": DEVIATION,
        "magic": MAGIC,
        "comment": comment,
        "type_time": mt5.ORDER_TIME_GTC,
        "type_filling": filling_mode(symbol),
    }
    result = mt5.order_send(request)
    check_trade_blocked(result)
    placed_retcode = getattr(mt5, "TRADE_RETCODE_PLACED", mt5.TRADE_RETCODE_DONE)
    invalid_price_retcode = getattr(mt5, "TRADE_RETCODE_INVALID_PRICE", 10015)
    if result is not None and result.retcode == invalid_price_retcode:
        raise PendingLevelReached(symbol, side, price, deal_price(symbol, side))
    if result is None or result.retcode not in (mt5.TRADE_RETCODE_DONE, placed_retcode):
        raise RuntimeError(f"Pending order failed: {result} / {mt5.last_error()}")
    return result


def modify_pending_order(order, symbol, level_price, stop_loss, take_profit_points):
    price = normalize_price(symbol, parse_positive(level_price, "Level price"))
    sl, tp = protective_prices(symbol, pending_order_side(order), price, stop_loss, take_profit_points)
    request = {
        "action": mt5.TRADE_ACTION_MODIFY,
        "order": order.ticket,
        "symbol": symbol,
        "price": price,
        "sl": sl,
        "tp": tp,
        "magic": MAGIC,
        "comment": order.comment,
        "type_time": mt5.ORDER_TIME_GTC,
    }
    result = mt5.order_send(request)
    if result is None or result.retcode != mt5.TRADE_RETCODE_DONE:
        raise RuntimeError(f"Pending order modify failed: {result} / {mt5.last_error()}")
    return result, sl, tp


def replace_pending_order(symbol, side, level_index, current_level_price, next_level_price=None, volume=None, stop_loss=None, take_profit_points=None, strategy_mode=None):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    comment = level_comment(side, level_index, strategy_mode)
    if volume is None:
        volume = next_level_price
        next_level_price = current_level_price
    pending = existing_pending_order(real_symbol, side, comment, current_level_price)
    if pending is None:
        raise RuntimeError(f"Pending order not found for {side} leg {level_index}")

    normalized_volume = normalize_volume(real_symbol, volume)
    next_price = normalize_price(real_symbol, parse_positive(next_level_price, "Level price"))
    next_sl = stop_loss if stop_loss is not None else pending.sl
    if take_profit_points is None:
        take_profit_points = abs(float(pending.price_open) - float(pending.tp))
    desired_sl, desired_tp = protective_prices(real_symbol, side, next_price, next_sl, take_profit_points)

    same_volume = abs(float(pending.volume_current) - normalized_volume) < 1e-8
    if same_volume and price_matches(pending.price_open, next_price) and price_matches(pending.sl, desired_sl) and price_matches(pending.tp, desired_tp):
        return {
            "ok": True,
            "skipped": True,
            "pending": True,
            "brokerOrderId": str(pending.ticket),
            "price": pending.price_open,
            "volume": pending.volume_current,
            "symbol": real_symbol
        }
    if same_volume:
        _result, _sl, _tp = modify_pending_order(pending, real_symbol, next_price, next_sl, take_profit_points)
        return {
            "ok": True,
            "pending": True,
            "brokerOrderId": str(pending.ticket),
            "price": next_price,
            "volume": normalized_volume,
            "symbol": real_symbol
        }

    old_volume = pending.volume_current
    price = pending.price_open
    old_stop_loss = pending.sl
    old_take_profit_points = abs(float(pending.price_open) - float(pending.tp))
    cancel_pending_order(pending)
    try:
        result = send_pending_limit(
            real_symbol,
            side,
            normalized_volume,
            next_price,
            comment,
            next_sl,
            take_profit_points
        )
    except Exception as replacement_error:
        try:
            send_pending_limit(
                real_symbol,
                side,
                old_volume,
                price,
                comment,
                old_stop_loss,
                old_take_profit_points
            )
        except Exception as rollback_error:
            raise RuntimeError(
                f"Pending lot update failed and rollback failed: update={replacement_error}; rollback={rollback_error}"
            )
        raise RuntimeError(f"Pending lot update failed; original order restored: {replacement_error}")

    return {
        "ok": True,
        "pending": True,
        "brokerOrderId": str(result.order),
        "price": next_price,
        "volume": normalized_volume,
        "symbol": real_symbol
    }


def update_position_protection(symbol, side, level_index, level_price, stop_loss, take_profit_points, strategy_mode=None, broker_ticket=None):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    comment = level_comment(side, level_index, strategy_mode)
    normalized_level = normalize_price(real_symbol, parse_positive(level_price, "Level price"))
    updated = []
    changed = []
    last_tp = None
    positions = mt5.positions_get(symbol=real_symbol)
    if positions is None:
        raise RuntimeError(f"Could not read positions: {mt5.last_error()}")
    for pos in positions:
        if pos.magic != MAGIC or position_side(pos) != side:
            continue
        if broker_ticket:
            if str(pos.ticket) != str(broker_ticket) and str(getattr(pos, "identifier", "")) != str(broker_ticket):
                continue
        else:
            if not comment_matches(pos.comment, side, level_index, strategy_mode, include_mode_legacy=True):
                continue
            if not price_matches(pos.price_open, normalized_level):
                continue
        # Always derive TP from THIS position's fill/entry so legs never share one TP.
        sl, tp = protective_prices(real_symbol, side, pos.price_open, stop_loss, take_profit_points)
        last_tp = tp
        if price_matches(pos.sl, sl) and price_matches(pos.tp, tp):
            updated.append(str(pos.ticket))
            continue
        request = {
            "action": mt5.TRADE_ACTION_SLTP,
            "position": pos.ticket,
            "symbol": real_symbol,
            "sl": sl,
            "tp": tp,
            "magic": MAGIC,
            "comment": comment,
        }
        result = mt5.order_send(request)
        check_trade_blocked(result)
        if result is None or result.retcode != mt5.TRADE_RETCODE_DONE:
            raise RuntimeError(f"Position protection update failed: {result} / {mt5.last_error()}")
        updated.append(str(pos.ticket))
        changed.append(str(pos.ticket))
    if not updated:
        raise RuntimeError(f"Open position not found for {side} leg {level_index}")
    return {
        "ok": True,
        "skipped": len(changed) == 0,
        "brokerOrderId": ",".join(updated),
        "symbol": real_symbol,
        "takeProfit": last_tp
    }


def open_order(
    symbol,
    side,
    volume,
    level_index=None,
    level_price=None,
    stop_loss=None,
    take_profit_points=None,
    pending_kind="LIMIT",
    strategy_mode=None
):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    comment = level_comment(side, level_index, strategy_mode)
    normalized_level = None
    if level_price is not None and str(level_price).strip():
        normalized_level = normalize_price(real_symbol, parse_positive(level_price, "Level price"))
    if normalized_level is None:
        return {
            "ok": True,
            "skipped": True,
            "reason": "Entry skipped because level price is required; market entry orders are disabled",
            "symbol": real_symbol
        }
    pending = existing_pending_order(real_symbol, side, comment, normalized_level)
    if pending:
        return {
            "ok": True,
            "skipped": True,
            "pending": True,
            "brokerOrderId": str(pending.ticket),
            "price": pending.price_open,
            "symbol": real_symbol
        }

    pos = existing_position(real_symbol, side, comment, normalized_level)
    if pos is not None:
        return {"ok": True, "skipped": True, "brokerOrderId": str(pos.ticket),
                "price": pos.price_open, "volume": pos.volume, "symbol": real_symbol}

    current_price = deal_price(real_symbol, side)
    if normalized_level is not None:
        try:
            result = send_pending_limit(real_symbol, side, volume, normalized_level, comment, stop_loss, take_profit_points, pending_kind)
        except PendingLevelReached as reached:
            return skipped_reached_level(real_symbol, side, reached.level_price, reached.market_price)
        return {"ok": True, "pending": True, "brokerOrderId": str(result.order), "price": normalized_level, "symbol": real_symbol}

    return {
        "ok": True,
        "skipped": True,
        "reason": "Entry skipped because market entry orders are disabled",
        "symbol": real_symbol
    }


def open_market_order(symbol, side, volume, level_index=None, level_price=None, stop_loss=None, take_profit_points=None, strategy_mode=None):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    comment = level_comment(side, level_index, strategy_mode)
    normalized_level = None
    if level_price is not None and str(level_price).strip():
        normalized_level = normalize_price(real_symbol, parse_positive(level_price, "Level price"))

    pending = existing_pending_order(real_symbol, side, comment, normalized_level)
    if pending:
        return {
            "ok": True,
            "skipped": True,
            "pending": True,
            "brokerOrderId": str(pending.ticket),
            "price": pending.price_open,
            "volume": pending.volume_current,
            "symbol": real_symbol
        }

    pos = existing_position(real_symbol, side, comment, normalized_level)
    if pos is not None:
        return {"ok": True, "skipped": True, "brokerOrderId": str(pos.ticket),
                "price": pos.price_open, "volume": pos.volume, "symbol": real_symbol}

    result = send_market_deal(real_symbol, side, volume, comment, None, stop_loss, take_profit_points)
    return {
        "ok": True,
        "pending": False,
        "brokerOrderId": str(result.order),
        "price": result.price,
        "volume": result.volume,
        "symbol": real_symbol
    }


def close_order(
    symbol,
    side=None,
    volume=None,
    level_index=None,
    level_price=None,
    strategy_mode=None,
    close_pending=True,
    close_positions=True,
    broker_ticket=None,
):
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    closed = []
    normalized_level = None
    side = None if side in (None, "") else side
    volume = None if volume in (None, "") else volume
    level_index = None if level_index in (None, "") else level_index
    level_price = None if level_price in (None, "") else level_price
    strategy_mode = None if strategy_mode in (None, "") else strategy_mode
    broker_ticket = None if broker_ticket in (None, "") else str(broker_ticket)
    do_close_pending = parse_bool(close_pending) if not isinstance(close_pending, bool) else close_pending
    do_close_positions = parse_bool(close_positions) if not isinstance(close_positions, bool) else close_positions
    if level_price is not None and str(level_price).strip():
        normalized_level = normalize_price(real_symbol, parse_positive(level_price, "Level price"))

    if do_close_pending and broker_ticket is None:
        pending_orders = mt5.orders_get(symbol=real_symbol)
        if pending_orders is None:
            raise RuntimeError(f"Could not read pending orders: {mt5.last_error()}")
        for order in pending_orders:
            order_side = pending_order_side(order)
            expected_comment = level_comment(order_side, level_index, strategy_mode) if level_index else None
            if order.magic != MAGIC:
                continue
            if side and order_side != side:
                continue
            if expected_comment:
                order_comment_matches = comment_matches(order.comment, order_side, level_index, strategy_mode, include_mode_legacy=True)
                level_matches = normalized_level is not None and price_matches(order.price_open, normalized_level)
                if strategy_mode:
                    if not (order_comment_matches and (normalized_level is None or level_matches)):
                        continue
                elif not ((order_comment_matches and (normalized_level is None or level_matches)) or level_matches):
                    continue
            elif normalized_level is not None and not price_matches(order.price_open, normalized_level):
                continue
            result = cancel_pending_order(order)
            closed.append(str(result.order or order.ticket))
            if level_index or volume:
                break

    if do_close_positions:
        positions = mt5.positions_get(symbol=real_symbol)
        if positions is None:
            raise RuntimeError(f"Could not read positions: {mt5.last_error()}")
        for pos in positions:
            if pos.magic != MAGIC:
                continue
            if broker_ticket is not None and str(pos.ticket) != broker_ticket and str(getattr(pos, "identifier", "")) != broker_ticket:
                continue
            pos_side = position_side(pos)
            if side and pos_side != side:
                continue
            if broker_ticket is None:
                expected_comment = level_comment(pos_side, level_index, strategy_mode) if level_index else None
                if expected_comment:
                    position_comment_matches = comment_matches(pos.comment, pos_side, level_index, strategy_mode, include_mode_legacy=True)
                    level_matches = normalized_level is not None and price_matches(pos.price_open, normalized_level)
                    if not (position_comment_matches and (normalized_level is None or level_matches)):
                        continue
                elif normalized_level is not None and not price_matches(pos.price_open, normalized_level):
                    continue
            close_side = "SELL" if pos_side == "BUY" else "BUY"
            close_volume = normalize_volume(real_symbol, min(float(volume or pos.volume), pos.volume))
            try:
                result = send_market_deal(real_symbol, close_side, close_volume, "adaptive-grid-close", pos.ticket)
            except RuntimeError:
                remaining = mt5.positions_get(ticket=pos.ticket)
                if remaining is not None and len(remaining) == 0:
                    closed.append(str(pos.ticket))
                    if volume or broker_ticket is not None:
                        break
                    continue
                raise
            closed.append(str(result.order))
            if volume or broker_ticket is not None:
                break
    return {"ok": True, "brokerOrderId": ",".join(closed), "symbol": real_symbol}


def parse_bool(value):
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "yes", "y", "on")


def normalize_side_filter(side):
    text = str(side or "").strip().upper()
    if text in ("BUY", "SELL"):
        return text
    return None


def clear_orders(symbol, clear_pending=False, clear_positions=False, side=None):
    """Clear strategy orders. Both flags default False so a missing arg cannot wipe live positions.
    Optional side ("BUY"/"SELL") limits the clear to that side only — used so config saves and
    direction-switch OFF can keep opposite-side pending/open untouched.
    """
    ensure_live_enabled()
    real_symbol = resolve_symbol(symbol)
    do_clear_pending = parse_bool(clear_pending)
    do_clear_positions = parse_bool(clear_positions)
    side_filter = normalize_side_filter(side)
    closed = []
    errors = []

    if do_clear_pending:
        # Read ALL pendings, filter by MAGIC. Symbol-filtered gets miss orders when
        # resolve aliases differ from the broker name on the ticket (GOLD.i vs XAUUSD).
        pending_orders = mt5.orders_get()
        if pending_orders is None:
            raise RuntimeError(f"Could not read pending orders: {mt5.last_error()}")
        for order in pending_orders:
            if getattr(order, "magic", 0) != MAGIC:
                continue
            if side_filter and pending_order_side(order) != side_filter:
                continue
            try:
                result = cancel_pending_order(order)
                closed.append(str(getattr(result, "order", None) or order.ticket))
            except Exception as exc:
                # Keep clearing the rest; one bad ticket must not abort a 70+ grid.
                remaining = mt5.orders_get(ticket=int(order.ticket))
                if remaining is None or len(remaining) == 0:
                    closed.append(str(order.ticket))
                else:
                    errors.append(f"{order.ticket}:{exc}")

    if do_clear_positions:
        positions = mt5.positions_get()
        if positions is None:
            raise RuntimeError(f"Could not read positions: {mt5.last_error()}")
        for pos in positions:
            if getattr(pos, "magic", 0) != MAGIC:
                continue
            if side_filter and position_side(pos) != side_filter:
                continue
            close_side = "SELL" if position_side(pos) == "BUY" else "BUY"
            close_symbol = str(getattr(pos, "symbol", "") or real_symbol)
            try:
                result = send_market_deal(close_symbol, close_side, pos.volume, "adaptive-grid-close", pos.ticket)
                closed.append(str(result.order))
            except Exception as exc:
                remaining = mt5.positions_get(ticket=pos.ticket)
                if remaining is None or len(remaining) == 0:
                    closed.append(str(pos.ticket))
                else:
                    errors.append(f"pos:{pos.ticket}:{exc}")

    if errors and not closed:
        raise RuntimeError(f"Clear failed for all targets: {errors[0]}")

    return {
        "ok": True,
        "brokerOrderId": ",".join(closed),
        "symbol": real_symbol,
        "clearedPending": do_clear_pending,
        "clearedPositions": do_clear_positions,
        "side": side_filter,
        "errors": errors[:20],
        "errorCount": len(errors),
    }


def symbols(query=""):
    q = str(query or "").strip().upper()
    rows = []
    for item in mt5.symbols_get() or []:
        name = str(item.name)
        upper = name.upper()
        if q:
            if q not in upper:
                continue
        elif not ("XAU" in upper or "GOLD" in upper or "GAU" in upper):
            continue
        rows.append(name)

    def rank(name):
        upper = name.upper()
        if upper == "XAUUSD":
            return (0, upper)
        if upper.startswith("XAU"):
            return (1, upper)
        if "GOLD" in upper:
            return (2, upper)
        return (3, upper)

    rows.sort(key=rank)
    return {"ok": True, "symbols": rows[:200]}


def positions(symbol):
    real_symbol = resolve_symbol(symbol)
    # Keep the trader-facing configured symbol in snapshots.
    reported_symbol = symbol
    rows = []
    tick_info = mt5.symbol_info_tick(real_symbol)
    bid = tick_info.bid if tick_info else None
    ask = tick_info.ask if tick_info else None
    all_positions = mt5.positions_get()
    if all_positions is None:
        raise RuntimeError(f"Could not read positions: {mt5.last_error()}")
    for pos in all_positions:
        if pos.magic != MAGIC:
            continue
        if not (
            symbols_same_family(pos.symbol, symbol)
            or symbols_same_family(pos.symbol, real_symbol)
            or normalize_symbol_key(pos.symbol) == normalize_symbol_key(real_symbol)
        ):
            continue
        side = "BUY" if pos.type == mt5.POSITION_TYPE_BUY else "SELL"
        current_price = bid if side == "BUY" else ask
        rows.append({
            "brokerOrderId": str(pos.ticket),
            "positionIdentifier": str(getattr(pos, "identifier", pos.ticket)),
            "symbol": reported_symbol,
            "side": side,
            "volume": pos.volume,
            "entryPrice": pos.price_open,
            "currentPrice": current_price,
            "stopLoss": pos.sl,
            "takeProfit": pos.tp,
            "profit": pos.profit,
            "swap": pos.swap,
            "comment": pos.comment,
            "openedAt": datetime.fromtimestamp(pos.time, timezone.utc).isoformat() if pos.time else None
        })
    return rows


def pending_orders(symbol):
    real_symbol = resolve_symbol(symbol)
    # Keep the trader-facing configured symbol in snapshots.
    reported_symbol = symbol
    rows = []
    all_orders = mt5.orders_get()
    if all_orders is None:
        raise RuntimeError(f"Could not read pending orders: {mt5.last_error()}")
    for order in all_orders:
        if order.magic != MAGIC:
            continue
        if not (
            symbols_same_family(order.symbol, symbol)
            or symbols_same_family(order.symbol, real_symbol)
            or normalize_symbol_key(order.symbol) == normalize_symbol_key(real_symbol)
        ):
            continue
        rows.append({
            "brokerOrderId": str(order.ticket),
            "symbol": reported_symbol,
            "side": pending_order_side(order),
            "volume": order.volume_current,
            "price": order.price_open,
            "stopLoss": order.sl,
            "takeProfit": order.tp,
            "orderType": str(order.type),
            "comment": order.comment,
            "placedAt": datetime.fromtimestamp(order.time_setup, timezone.utc).isoformat() if order.time_setup else None
        })
    return rows


def live_snapshot(symbol):
    # Read pending orders first: a fill between reads remains visible in at least
    # one collection, so it cannot be mistaken for a cancelled order.
    pending = pending_orders(symbol)
    opened = positions(symbol)
    return {
        "tick": tick(symbol),
        "account": account(),
        "market": day_range(symbol),
        "positions": opened,
        "pendingOrders": pending
    }


def dispatch(args):
    cmd = args[0]
    if cmd == "tick":
        return tick(args[1])
    if cmd == "account":
        return account()
    if cmd == "day_range":
        return day_range(args[1])
    if cmd == "open":
        return open_order(
            args[1],
            args[2],
            args[3],
            args[4] if len(args) > 4 else None,
            args[5] if len(args) > 5 else None,
            args[6] if len(args) > 6 else None,
            args[7] if len(args) > 7 else None,
            args[8] if len(args) > 8 else "LIMIT",
            args[9] if len(args) > 9 else None
        )
    if cmd == "open_market":
        return open_market_order(
            args[1],
            args[2],
            args[3],
            args[4] if len(args) > 4 else None,
            args[5] if len(args) > 5 else None,
            args[6] if len(args) > 6 else None,
            args[7] if len(args) > 7 else None,
            args[8] if len(args) > 8 else None
        )
    if cmd == "close":
        return close_order(
            args[1],
            args[2] if len(args) > 2 else None,
            args[3] if len(args) > 3 else None,
            args[4] if len(args) > 4 else None,
            args[5] if len(args) > 5 else None,
            args[6] if len(args) > 6 else None,
            args[7] if len(args) > 7 else True,
            args[8] if len(args) > 8 else True,
            args[9] if len(args) > 9 else None,
        )
    if cmd == "cancel_pending_ticket":
        return cancel_pending_ticket(args[1], args[2])
    if cmd == "clear":
        # Missing flags must mean "do nothing", never "close everything".
        return clear_orders(
            args[1],
            args[2] if len(args) > 2 else False,
            args[3] if len(args) > 3 else False,
            args[4] if len(args) > 4 else None,
        )
    if cmd == "symbols":
        return symbols(args[1] if len(args) > 1 else "")
    if cmd == "positions":
        return positions(args[1])
    if cmd == "pending_orders":
        return pending_orders(args[1])
    if cmd == "replace_pending":
        return replace_pending_order(
            args[1],
            args[2],
            args[3],
            args[4],
            args[5] if len(args) > 5 else None,
            args[6] if len(args) > 6 else None,
            args[7] if len(args) > 7 else None,
            args[8] if len(args) > 8 else None,
            args[9] if len(args) > 9 else None
        )
    if cmd == "update_position_protection":
        return update_position_protection(
            args[1],
            args[2],
            args[3],
            args[4],
            args[5],
            args[6],
            args[7] if len(args) > 7 else None,
            args[8] if len(args) > 8 else None
        )
    if cmd == "live_snapshot":
        return live_snapshot(args[1])
    raise RuntimeError(f"Unknown command: {cmd}")


def serve():
    for line in sys.stdin:
        try:
            msg = json.loads(line)
            response = {"id": msg.get("id"), "ok": True, "data": dispatch(msg.get("args", []))}
        except Exception as exc:
            response = {"id": msg.get("id") if "msg" in locals() else None, "ok": False, "error": str(exc)}
        print(json.dumps(response), flush=True)


def main():
    init()
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        serve()
        return
    try:
        print(json.dumps(dispatch(sys.argv[1:])))
    except Exception as exc:
        fail(str(exc))


if __name__ == "__main__":
    main()

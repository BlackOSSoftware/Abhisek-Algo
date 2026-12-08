import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

# No terminal connection or broker orders are allowed in these tests.
fake_mt5 = SimpleNamespace(POSITION_TYPE_BUY=0, ORDER_TYPE_BUY_LIMIT=2,
                          ORDER_TYPE_BUY_STOP=4, ORDER_TYPE_BUY_STOP_LIMIT=6)
spec = importlib.util.spec_from_file_location("bridge_under_test", Path(__file__).with_name("mt5_bridge.py"))
bridge = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"MetaTrader5": fake_mt5}):
    spec.loader.exec_module(bridge)


class TakeProfitTests(unittest.TestCase):
    def test_points_and_percentage_targets_for_both_sides(self):
        with patch.object(bridge, "normalize_price", side_effect=lambda s, p: round(float(p), 2)):
            for side, stop, target in [("BUY", 4200, 4404.4), ("SELL", 4600, 4395.6)]:
                self.assertEqual(bridge.protective_prices("GOLD", side, 4400, stop, "0.1%"), (stop, target))
            self.assertEqual(bridge.protective_prices("GOLD", "BUY", 4400, 4200, 5), (4200, 4405))
            self.assertEqual(bridge.protective_prices("GOLD", "BUY", 4500, 4200, "0.1%")[1], 4504.5)


class DuplicateProtectionTests(unittest.TestCase):
    def setUp(self):
        self.pos = SimpleNamespace(ticket=2310297631, identifier=2310297631,
                                   symbol="GOLD.i#", magic=bridge.MAGIC, type=0,
                                   comment="ag-B-3", price_open=4346.03, volume=0.01)
        fake_mt5.positions_get = Mock(return_value=[self.pos])
        fake_mt5.orders_get = Mock(return_value=[])
        fake_mt5.history_orders_get = Mock(return_value=[SimpleNamespace(
            symbol="GOLD.i#", magic=bridge.MAGIC, price_open=4346.1)])
        fake_mt5.last_error = Mock(return_value="test error")
        fake_mt5.order_send = Mock(side_effect=AssertionError("No orders allowed"))

    def test_slipped_fill_blocks_duplicate_pending_and_market_entries(self):
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "normalize_price", side_effect=lambda s, p: float(p)):
            for opener in (bridge.open_order, bridge.open_market_order):
                result = opener("GOLD.i#", "BUY", 0.01, 3, 4346.1, 4200, 5)
                self.assertTrue(result["skipped"])
                self.assertEqual(result["brokerOrderId"], "2310297631")
        fake_mt5.order_send.assert_not_called()

    def test_different_grid_price_with_same_comment_remains_distinct(self):
        self.assertIsNone(bridge.existing_position("GOLD.i#", "BUY", "ag-B-3", 4340))

    def test_failed_reads_are_not_empty_accounts(self):
        fake_mt5.positions_get.return_value = None
        with self.assertRaisesRegex(RuntimeError, "Could not read positions"):
            bridge.read_positions("GOLD.i#")
        fake_mt5.orders_get.return_value = None
        with self.assertRaisesRegex(RuntimeError, "Could not read pending"):
            bridge.existing_pending_order("GOLD.i#", "BUY", "ag-B-3", 4346.1)

    def test_missing_history_blocks_entry_instead_of_guessing(self):
        for history in (None, []):
            fake_mt5.history_orders_get.return_value = history
            with self.assertRaises(RuntimeError):
                bridge.existing_position("GOLD.i#", "BUY", "ag-B-3", 4346.1)

    def test_snapshot_reads_pending_before_positions_to_cover_fill_transition(self):
        calls = []
        with patch.object(bridge, "pending_orders", side_effect=lambda s: calls.append("pending") or []), patch.object(bridge, "positions", side_effect=lambda s: calls.append("positions") or [self.pos]), patch.object(bridge, "tick"), patch.object(bridge, "account"), patch.object(bridge, "day_range"):
            snapshot = bridge.live_snapshot("GOLD.i#")
        self.assertEqual(calls, ["pending", "positions"])
        self.assertEqual(snapshot["positions"], [self.pos])

    def test_daily_extremes_use_current_and_previous_completed_candles(self):
        fake_mt5.TIMEFRAME_D1 = 1440
        fake_mt5.copy_rates_from_pos = Mock(return_value=[
            {"time": 1789084800, "open": 4330, "high": 4350, "low": 4300},
            {"time": 1789171200, "open": 4340, "high": 4352, "low": 4298}
        ])
        with patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"):
            market = bridge.day_range("GOLD.i#")
        self.assertEqual(market["todayHigh"], 4352)
        self.assertEqual(market["todayLow"], 4298)
        self.assertEqual(market["previousDayHigh"], 4350)
        self.assertEqual(market["previousDayLow"], 4300)
        fake_mt5.copy_rates_from_pos.assert_called_once_with("GOLD.i#", 1440, 0, 2)

    def test_absent_previous_candle_does_not_substitute_today(self):
        fake_mt5.TIMEFRAME_D1 = 1440
        fake_mt5.copy_rates_from_pos = Mock(return_value=[
            {"time": 1789171200, "open": 4340, "high": 4352, "low": 4298}
        ])
        with patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"):
            market = bridge.day_range("GOLD.i#")
        self.assertIsNone(market["previousDayHigh"])
        self.assertIsNone(market["previousDayLow"])

    def test_breakout_cancel_cannot_close_a_filled_position(self):
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"):
            result = bridge.cancel_pending_ticket("GOLD.i#", self.pos.ticket)
        self.assertTrue(result["skipped"])
        fake_mt5.order_send.assert_not_called()

    def test_close_order_ignores_positions_with_foreign_magic(self):
        foreign = SimpleNamespace(ticket=99, symbol="GOLD.i#", magic=bridge.MAGIC + 1, type=1,
                                  comment="ag-a-S-19", price_open=3791.18, volume=0.01)
        fake_mt5.positions_get = Mock(return_value=[foreign])
        fake_mt5.orders_get = Mock(return_value=[])
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "normalize_price", side_effect=lambda s, p: float(p)):
            result = bridge.close_order("GOLD.i#", "SELL", 0.01, 19, 3791.18, "auto")
        self.assertEqual(result["brokerOrderId"], "")
        fake_mt5.order_send.assert_not_called()

    def test_close_pending_false_never_market_closes_a_fill(self):
        filled = SimpleNamespace(ticket=59688363253, identifier=59688363253, symbol="GOLD.i#",
                                 magic=bridge.MAGIC, type=1, comment="ag-a-S-19",
                                 price_open=3791.18, volume=0.01)
        fake_mt5.positions_get = Mock(return_value=[filled])
        fake_mt5.orders_get = Mock(return_value=[])
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "normalize_price", side_effect=lambda s, p: float(p)):
            result = bridge.close_order("GOLD.i#", "SELL", 0.01, 19, 3791.18, "auto",
                                       close_pending=False, close_positions=False)
        self.assertEqual(result["brokerOrderId"], "")
        fake_mt5.order_send.assert_not_called()

    def test_daily_realized_pnl_sums_strategy_deals_for_ist_day(self):
        fake_mt5.DEAL_TYPE_BALANCE = 2
        fake_mt5.history_deals_get = Mock(return_value=[
            SimpleNamespace(magic=bridge.MAGIC, type=0, profit=5.0, swap=0.0, commission=0.0),
            SimpleNamespace(magic=bridge.MAGIC, type=0, profit=-0.34, swap=0.0, commission=0.0),
            SimpleNamespace(magic=bridge.MAGIC, type=2, profit=100000.0, swap=0.0, commission=0.0),
            SimpleNamespace(magic=999, type=0, profit=9.0, swap=0.0, commission=0.0),
        ])
        self.assertAlmostEqual(bridge.daily_realized_pnl(), 4.66)

    def test_strategy_floating_pnl_ignores_foreign_magic(self):
        fake_mt5.positions_get = Mock(return_value=[
            SimpleNamespace(magic=bridge.MAGIC, profit=12.5, swap=-0.2, commission=-0.3),
            SimpleNamespace(magic=bridge.MAGIC, profit=1.0, swap=0.0, commission=0.0),
            SimpleNamespace(magic=999, profit=500.0, swap=0.0, commission=0.0),
        ])
        self.assertAlmostEqual(bridge.strategy_floating_pnl(), 13.0)

    def test_ticket_close_does_not_cancel_same_level_reentry_pending(self):
        pending = SimpleNamespace(ticket=111, symbol="GOLD.i#", magic=bridge.MAGIC,
                                  type=fake_mt5.ORDER_TYPE_BUY_LIMIT + 1, comment="ag-a-S-19",
                                  price_open=3791.18, volume_current=0.01)
        # SELL pending types: keep side helper happy via patch
        open_pos = SimpleNamespace(ticket=222, identifier=222, symbol="GOLD.i#", magic=bridge.MAGIC,
                                   type=1, comment="ag-a-S-19", price_open=3791.18, volume=0.01)
        fake_mt5.orders_get = Mock(return_value=[pending])
        fake_mt5.positions_get = Mock(return_value=[open_pos])
        fake_mt5.order_send = Mock(return_value=SimpleNamespace(retcode=0, order=333, comment="ok"))
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "normalize_price", side_effect=lambda s, p: float(p)), patch.object(bridge, "normalize_volume", side_effect=lambda s, v: float(v)), patch.object(bridge, "send_market_deal", return_value=SimpleNamespace(order=333)) as send_close, patch.object(bridge, "cancel_pending_order") as cancel_pending:
            result = bridge.close_order("GOLD.i#", "SELL", 0.01, 19, 3791.18, "auto",
                                       close_pending=False, close_positions=True, broker_ticket="222")
        self.assertEqual(result["brokerOrderId"], "333")
        send_close.assert_called_once()
        cancel_pending.assert_not_called()

    def test_clear_pending_only_does_not_close_live_positions(self):
        pending = SimpleNamespace(ticket=111, symbol="GOLD.i#", magic=bridge.MAGIC, comment="ag-a-S-1")
        open_pos = SimpleNamespace(ticket=222, identifier=222, symbol="GOLD.i#", magic=bridge.MAGIC,
                                   type=1, comment="ag-a-S-1", price_open=3791.18, volume=0.01)
        fake_mt5.orders_get = Mock(return_value=[pending])
        fake_mt5.positions_get = Mock(return_value=[open_pos])
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "cancel_pending_order", return_value=SimpleNamespace(order=111)) as cancel_pending, patch.object(bridge, "send_market_deal") as send_close:
            result = bridge.clear_orders("GOLD.i#", clear_pending=True, clear_positions=False)
        self.assertTrue(result["clearedPending"])
        self.assertFalse(result["clearedPositions"])
        cancel_pending.assert_called_once()
        send_close.assert_not_called()

    def test_clear_defaults_do_not_wipe_account(self):
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i#"), patch.object(bridge, "cancel_pending_order") as cancel_pending, patch.object(bridge, "send_market_deal") as send_close:
            fake_mt5.orders_get = Mock(return_value=[])
            fake_mt5.positions_get = Mock(return_value=[])
            result = bridge.clear_orders("GOLD.i#")
        self.assertFalse(result["clearedPending"])
        self.assertFalse(result["clearedPositions"])
        cancel_pending.assert_not_called()
        send_close.assert_not_called()

    def test_resolve_symbol_keeps_configured_gold_name(self):
        bridge._last_resolved.clear()
        fake_mt5.symbol_info = Mock(side_effect=lambda name: SimpleNamespace(visible=True) if name == "GOLD.i" else None)
        fake_mt5.symbol_select = Mock(return_value=True)
        fake_mt5.symbols_get = Mock(return_value=[
            SimpleNamespace(name="XAUUSD"),
            SimpleNamespace(name="GOLD.i"),
        ])
        self.assertEqual(bridge.resolve_symbol("GOLD.i"), "GOLD.i")

    def test_resolve_symbol_prefers_configured_gold_over_xauusd_in_list(self):
        bridge._last_resolved.clear()
        fake_mt5.symbol_info = Mock(return_value=None)
        fake_mt5.symbol_select = Mock(return_value=True)
        fake_mt5.symbols_get = Mock(return_value=[
            SimpleNamespace(name="XAUUSD"),
            SimpleNamespace(name="GOLD.i"),
        ])
        self.assertEqual(bridge.resolve_symbol("GOLD.i"), "GOLD.i")

    def test_resolve_symbol_auto_picks_gold_when_configured_name_missing(self):
        bridge._last_resolved.clear()
        fake_mt5.symbol_info = Mock(return_value=None)
        fake_mt5.symbol_select = Mock(return_value=True)
        fake_mt5.symbols_get = Mock(return_value=[
            SimpleNamespace(name="EURUSD"),
            SimpleNamespace(name="XAUUSD"),
        ])
        self.assertEqual(bridge.resolve_symbol("GOLD.i"), "XAUUSD")

    def test_clear_cancels_magic_pendings_without_symbol_filter(self):
        pending = SimpleNamespace(ticket=111, symbol="GOLD.i", magic=bridge.MAGIC, comment="ag-a-S-1")
        foreign = SimpleNamespace(ticket=999, symbol="EURUSD", magic=999, comment="other")
        fake_mt5.orders_get = Mock(return_value=[pending, foreign])
        fake_mt5.positions_get = Mock(return_value=[])
        with patch.object(bridge, "ensure_live_enabled"), patch.object(bridge, "resolve_symbol", return_value="GOLD.i"), patch.object(bridge, "cancel_pending_order", return_value=SimpleNamespace(order=111)) as cancel_pending:
            result = bridge.clear_orders("GOLD.i", clear_pending=True, clear_positions=False)
        self.assertTrue(result["clearedPending"])
        cancel_pending.assert_called_once_with(pending)
        fake_mt5.orders_get.assert_called_with()


if __name__ == "__main__":
    unittest.main()

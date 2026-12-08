import type { AppSettings } from "@/lib/types";

export const defaultSettings: AppSettings = {
  tickExecutionEnabled: true,
  disableClearPendingOrders: true,
  disableCloseLivePositions: true,
  directionSwitchClearPendingOrders: false,
  directionSwitchCloseLivePositions: false,
  modeSwitchClearPendingOrders: true,
  modeSwitchCloseLivePositions: false,
  adaptiveHighLowMode: "auto",
  manualAdaptiveHigh: null,
  manualAdaptiveLow: null,
  adaptiveDailyResetTime: "02:30",
  recentDailyResetTime: "03:30",
  recentLegCount: 0
};

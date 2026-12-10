import type { StrategyConfig } from "./types";

type TakeProfitConfig = Pick<StrategyConfig, "individualTakeProfit" | "takeProfitType"> & {
  legs?: StrategyConfig["legs"];
};

export function resolveLegTakeProfitValue(config: TakeProfitConfig, legIndex?: number): number {
  if (legIndex && legIndex >= 1) {
    const legTp = config.legs?.[legIndex - 1]?.takeProfit;
    if (typeof legTp === "number" && Number.isFinite(legTp) && legTp > 0) {
      return legTp;
    }
  }
  return config.individualTakeProfit;
}

export function takeProfitDistance(config: TakeProfitConfig, entryPrice: number, legIndex?: number): number {
  const value = resolveLegTakeProfitValue(config, legIndex);
  return config.takeProfitType === "percentage" ? (entryPrice * value) / 100 : value;
}

// Preserve the unit across the bridge so market orders use the current deal price.
export function brokerTakeProfit(config: TakeProfitConfig, legIndex?: number): number | string {
  const value = resolveLegTakeProfitValue(config, legIndex);
  return config.takeProfitType === "percentage" ? `${value}%` : value;
}

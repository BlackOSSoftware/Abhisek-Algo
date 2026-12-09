import type { Side } from "@/lib/types";

/** True while a limit entry is still waiting on the correct side of market. */
export function isPendingWaiting(side: Side, levelPrice: number, marketPrice: number) {
  return side === "BUY" ? levelPrice < marketPrice : levelPrice > marketPrice;
}

/**
 * Adaptive pending sync may cancel only when:
 * - the leg is disabled, or
 * - the adaptive level moved and the new price is already through market.
 *
 * Price reaching the *current* pending level is a fill, not a cancel.
 */
export function shouldCancelPendingOnAdaptiveSync(input: {
  legEnabled: boolean;
  side: Side;
  currentLevelPrice: number;
  nextLevelPrice: number;
  triggerPrice: number;
}) {
  if (!input.legEnabled) return true;
  if (!Number.isFinite(input.nextLevelPrice) || input.nextLevelPrice <= 0) return true;
  const levelMoved = Math.abs(input.nextLevelPrice - input.currentLevelPrice) > 1e-8;
  if (!levelMoved) return false;
  return !isPendingWaiting(input.side, input.nextLevelPrice, input.triggerPrice);
}

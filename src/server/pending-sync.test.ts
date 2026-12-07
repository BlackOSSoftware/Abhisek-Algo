import assert from "node:assert/strict";
import test from "node:test";
import { isPendingWaiting, shouldCancelPendingOnAdaptiveSync } from "./pending-sync";

test("sell pending stays waiting above bid and is reached at/through level", () => {
  assert.equal(isPendingWaiting("SELL", 3791.18, 3790), true);
  assert.equal(isPendingWaiting("SELL", 3791.18, 3791.18), false);
  assert.equal(isPendingWaiting("SELL", 3791.18, 3791.52), false);
});

test("buy pending stays waiting below ask and is reached at/through level", () => {
  assert.equal(isPendingWaiting("BUY", 3700, 3701), true);
  assert.equal(isPendingWaiting("BUY", 3700, 3700), false);
  assert.equal(isPendingWaiting("BUY", 3700, 3699), false);
});

test("price hitting current sell level is a fill, not an adaptive cancel", () => {
  assert.equal(
    shouldCancelPendingOnAdaptiveSync({
      legEnabled: true,
      side: "SELL",
      currentLevelPrice: 3791.18,
      nextLevelPrice: 3791.18,
      triggerPrice: 3791.52
    }),
    false
  );
});

test("disabled leg always cancels pending", () => {
  assert.equal(
    shouldCancelPendingOnAdaptiveSync({
      legEnabled: false,
      side: "SELL",
      currentLevelPrice: 3791.18,
      nextLevelPrice: 3791.18,
      triggerPrice: 3780
    }),
    true
  );
});

test("adaptive level move through market cancels old pending", () => {
  assert.equal(
    shouldCancelPendingOnAdaptiveSync({
      legEnabled: true,
      side: "SELL",
      currentLevelPrice: 3791.18,
      nextLevelPrice: 3788.18,
      triggerPrice: 3790
    }),
    true
  );
});

test("adaptive level move that is still waiting does not cancel", () => {
  assert.equal(
    shouldCancelPendingOnAdaptiveSync({
      legEnabled: true,
      side: "SELL",
      currentLevelPrice: 3791.18,
      nextLevelPrice: 3795.18,
      triggerPrice: 3790
    }),
    false
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { asClearFlag } from "./clear-flags";

test("only literal true clears or closes orders", () => {
  assert.equal(asClearFlag(true), true);
  assert.equal(asClearFlag(false), false);
  assert.equal(asClearFlag("true"), false);
  assert.equal(asClearFlag("false"), false);
  assert.equal(asClearFlag(1), false);
  assert.equal(asClearFlag(0), false);
  assert.equal(asClearFlag(null), false);
  assert.equal(asClearFlag(undefined), false);
});

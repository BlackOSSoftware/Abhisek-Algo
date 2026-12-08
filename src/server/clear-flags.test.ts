import assert from "node:assert/strict";
import test from "node:test";
import { asClearFlag } from "./clear-flags";

test("only explicit true clears or closes orders", () => {
  assert.equal(asClearFlag(true), true);
  assert.equal(asClearFlag("true"), true);
  assert.equal(asClearFlag("TRUE"), true);
  assert.equal(asClearFlag(1), true);
  assert.equal(asClearFlag(false), false);
  assert.equal(asClearFlag("false"), false);
  assert.equal(asClearFlag("0"), false);
  assert.equal(asClearFlag(0), false);
  assert.equal(asClearFlag(null), false);
  assert.equal(asClearFlag(undefined), false);
  assert.equal(asClearFlag(""), false);
});

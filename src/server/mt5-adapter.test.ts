import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import test from "node:test";
import { Mt5Adapter } from "./mt5-adapter";

function setup() {
  const children: ReturnType<typeof fakeChild>[] = [];
  const adapter = new Mt5Adapter((() => {
    const child = fakeChild();
    children.push(child);
    return child;
  }) as unknown as typeof spawn);
  return { adapter, children };
}

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    killed: false,
    kill() { this.killed = true; return true; }
  });
}

test("late close from failed bridge cannot reject replacement requests", async () => {
  const { adapter, children } = setup();
  const first = adapter.tick("GOLD");
  const rejection = assert.rejects(first, /No tick/);
  children[0].stdout.write(JSON.stringify({ id: "1", ok: false, error: "No tick" }) + "\n");
  await rejection;
  assert.equal(children[0].killed, true);
  const next = adapter.account();
  children[0].emit("close", 1);
  children[1].stdout.write(JSON.stringify({ id: "2", ok: true, data: { balance: 123 } }) + "\n");
  assert.deepEqual(await next, { balance: 123 });
});

test("timeout kills stalled bridge and next call starts a fresh process", async () => {
  const previous = process.env.MT5_REQUEST_TIMEOUT_MS;
  process.env.MT5_REQUEST_TIMEOUT_MS = "20";
  const { adapter, children } = setup();
  if (previous === undefined) delete process.env.MT5_REQUEST_TIMEOUT_MS;
  else process.env.MT5_REQUEST_TIMEOUT_MS = previous;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(adapter.account(), /timeout/);
    assert.equal(children[0].killed, true);
    const next = adapter.account();
    children[1].stdout.write(JSON.stringify({ id: "2", ok: true, data: {} }) + "\n");
    await next;
    assert.equal(children.length, 2);
  } finally { clearTimeout(keepAlive); }
});

test("spawn errors and malformed responses reject cleanly", async () => {
  const { adapter, children } = setup();
  const first = assert.rejects(adapter.account(), /ENOENT/);
  children[0].emit("error", new Error("ENOENT"));
  await first;
  const second = assert.rejects(adapter.account(), /Invalid MT5 bridge response/);
  children[1].stdout.write("not json\n");
  await second;
});

test("startup failure without a request id is reported immediately", async () => {
  const { adapter, children } = setup();
  const result = assert.rejects(adapter.account(), /MT5 initialize failed/);
  children[0].stdout.write(JSON.stringify({ ok: false, error: "MT5 initialize failed" }) + "\n");
  await result;
  assert.equal(children[0].killed, true);
});

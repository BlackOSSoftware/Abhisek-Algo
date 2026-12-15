import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { AccountSnapshot, AppSettings, BrokerPendingOrder, BrokerPosition, MarketState, Side, Tick } from "@/lib/types";

export interface Mt5OrderResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  pending?: boolean;
  brokerOrderId?: string;
  price?: number;
  volume?: number;
  error?: string;
}

export type Mt5BrokerPosition = BrokerPosition;
export type Mt5BrokerPendingOrder = BrokerPendingOrder;
export interface Mt5LiveSnapshot {
  tick: Tick;
  account: AccountSnapshot;
  market: MarketState;
  positions: Mt5BrokerPosition[];
  pendingOrders: Mt5BrokerPendingOrder[];
}

export class Mt5Adapter {
  private python = process.env.MT5_PYTHON ?? "python";
  private script = "scripts/mt5_bridge.py";
  private timeoutMs = positiveTimeout(process.env.MT5_REQUEST_TIMEOUT_MS, 8000);
  private child: ReturnType<typeof spawn> | null = null;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (reason?: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  private seq = 0;

  constructor(private readonly launch: typeof spawn = spawn) {}

  async tick(symbol: string): Promise<Tick> {
    return this.call<Tick>(["tick", symbol]);
  }

  async account(): Promise<AccountSnapshot> {
    return this.call<AccountSnapshot>(["account"]);
  }

  async dayRange(symbol: string): Promise<MarketState> {
    return this.call<MarketState>(["day_range", symbol]);
  }

  async open(
    symbol: string,
    side: Side,
    volume: number,
    levelIndex: number | undefined,
    levelPrice: number,
    stopLoss: number,
    takeProfitPoints: number | string,
    pendingOrderType?: "LIMIT" | "STOP",
    strategyMode?: AppSettings["adaptiveHighLowMode"]
  ): Promise<Mt5OrderResult> {
    const args = [
      "open",
      symbol,
      side,
      String(volume),
      String(levelIndex ?? ""),
      String(levelPrice),
      String(stopLoss),
      String(takeProfitPoints),
      pendingOrderType ?? "LIMIT",
      strategyMode ?? ""
    ];
    return this.call<Mt5OrderResult>(args);
  }

  async openMarket(
    symbol: string,
    side: Side,
    volume: number,
    levelIndex: number | undefined,
    levelPrice: number | undefined,
    stopLoss: number,
    takeProfitPoints: number | string,
    strategyMode?: AppSettings["adaptiveHighLowMode"]
  ): Promise<Mt5OrderResult> {
    return this.call<Mt5OrderResult>([
      "open_market",
      symbol,
      side,
      String(volume),
      String(levelIndex ?? ""),
      String(levelPrice ?? ""),
      String(stopLoss),
      String(takeProfitPoints),
      strategyMode ?? ""
    ]);
  }

  async close(
    symbol: string,
    side?: Side,
    volume?: number,
    levelIndex?: number,
    levelPrice?: number,
    strategyMode?: AppSettings["adaptiveHighLowMode"],
    options?: { closePending?: boolean; closePositions?: boolean; brokerTicket?: string }
  ): Promise<Mt5OrderResult> {
    const args = [
      "close",
      symbol,
      side ?? "",
      volume != null ? String(volume) : "",
      levelIndex != null ? String(levelIndex) : "",
      levelPrice != null ? String(levelPrice) : "",
      strategyMode ?? "",
      String(options?.closePending ?? true),
      String(options?.closePositions ?? true),
      options?.brokerTicket ?? ""
    ];
    return this.call<Mt5OrderResult>(args);
  }

  async clear(
    symbol: string,
    clearPendingOrders: boolean,
    closeLivePositions: boolean,
    side?: "BUY" | "SELL"
  ): Promise<Mt5OrderResult> {
    // Large grids can have 50–100+ pendings; 8s default times out mid-clear.
    const clearTimeoutMs = positiveTimeout(process.env.MT5_CLEAR_TIMEOUT_MS, 120_000);
    const args = ["clear", symbol, String(clearPendingOrders), String(closeLivePositions)];
    if (side) args.push(side);
    return this.call<Mt5OrderResult>(args, clearTimeoutMs);
  }

  async positions(symbol: string): Promise<Mt5BrokerPosition[]> {
    return this.call<Mt5BrokerPosition[]>(["positions", symbol]);
  }

  async pendingOrders(symbol: string): Promise<Mt5BrokerPendingOrder[]> {
    return this.call<Mt5BrokerPendingOrder[]>(["pending_orders", symbol]);
  }

  async cancelPendingTicket(symbol: string, ticket: string): Promise<Mt5OrderResult> {
    return this.call<Mt5OrderResult>(["cancel_pending_ticket", symbol, ticket]);
  }

  async replacePending(
    symbol: string,
    side: Side,
    levelIndex: number,
    currentLevelPrice: number,
    nextLevelPrice: number,
    volume: number,
    stopLoss: number,
    takeProfitPoints: number | string,
    strategyMode?: AppSettings["adaptiveHighLowMode"]
  ): Promise<Mt5OrderResult> {
    return this.call<Mt5OrderResult>([
      "replace_pending",
      symbol,
      side,
      String(levelIndex),
      String(currentLevelPrice),
      String(nextLevelPrice),
      String(volume),
      String(stopLoss),
      String(takeProfitPoints),
      strategyMode ?? ""
    ]);
  }

  async updatePositionProtection(
    symbol: string,
    side: Side,
    levelIndex: number,
    levelPrice: number,
    stopLoss: number,
    takeProfitPoints: number | string,
    brokerTicket?: string,
    strategyMode?: AppSettings["adaptiveHighLowMode"]
  ): Promise<Mt5OrderResult> {
    const args = [
      "update_position_protection",
      symbol,
      side,
      String(levelIndex),
      String(levelPrice),
      String(stopLoss),
      String(takeProfitPoints),
      strategyMode ?? ""
    ];
    if (brokerTicket) args.push(brokerTicket);
    return this.call<Mt5OrderResult>(args);
  }

  async liveSnapshot(symbol: string): Promise<Mt5LiveSnapshot> {
    return this.call<Mt5LiveSnapshot>(["live_snapshot", symbol]);
  }

  async symbols(query = ""): Promise<string[]> {
    const result = await this.call<{ symbols?: string[] }>(["symbols", query]);
    return Array.isArray(result?.symbols) ? result.symbols : [];
  }

  private call<T>(args: string[], timeoutMs = this.timeoutMs): Promise<T> {
    const child = this.ensureBridge();
    const waitMs = timeoutMs > 0 ? timeoutMs : this.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const id = String(++this.seq);
      const timer = setTimeout(() => {
        this.failBridge(child, new Error(`MT5 bridge timeout after ${waitMs}ms: ${args[0]}`));
      }, waitMs);
      timer.unref();
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      child.stdin!.write(`${JSON.stringify({ id, args })}\n`, (error) => {
        if (error) this.failBridge(child, error);
      });
    });
  }

  private ensureBridge() {
    if (this.child && !this.child.killed && this.child.stdin) return this.child;
    this.child = this.launch(this.python, [this.script, "serve"], {
      env: process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (!this.child.stdin || !this.child.stdout || !this.child.stderr) {
      throw new Error("Could not open MT5 bridge stdio");
    }
    const child = this.child;
    const rl = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    rl.on("line", (line) => {
      if (this.child !== child) return;
      let msg: { id: string; ok: boolean; data?: unknown; error?: string };
      try {
        msg = JSON.parse(line);
        if (!msg || typeof msg.ok !== "boolean") throw new Error("Invalid bridge response");
      } catch {
        this.failBridge(child, new Error("Invalid MT5 bridge response"));
        return;
      }
      if (!msg.id && !msg.ok) {
        this.failBridge(child, new Error(msg.error ?? "MT5 bridge startup failed"));
        return;
      }
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.data);
      else {
        const error = new Error(msg.error ?? "MT5 bridge error");
        if (shouldRestartBridge(error.message)) this.failBridge(child, error);
        pending.reject(error);
      }
    });
    // Diagnostic stderr output alone is not a failed protocol request.
    child.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    child.on("error", (error) => this.failBridge(child, error));
    child.stdin!.on("error", (error) => this.failBridge(child, error));
    child.on("close", (code) => {
      rl.close();
      this.failBridge(child, new Error(`MT5 bridge closed with code ${code}`));
    });
    return child;
  }

  private failBridge(child: ReturnType<typeof spawn>, error: Error) {
    // A late close/error from an old process must not invalidate its replacement.
    if (this.child !== child) return;
    this.child = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!child.killed) child.kill();
  }
}

function positiveTimeout(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function shouldRestartBridge(message: string) {
  return [
    "MT5 initialize failed",
    "MT5 login failed",
    "No account info",
    "No tick",
    "No D1 candle",
    "Symbol not found in MT5 Market Watch",
    "Could not read positions",
    "Could not read pending orders"
  ].some((part) => message.includes(part));
}

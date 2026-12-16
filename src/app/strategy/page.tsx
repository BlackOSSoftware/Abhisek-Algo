"use client";

import { takeProfitDistance } from "@/lib/take-profit";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Check, Percent, Plus, Save, Search, Target, Trash2, X } from "lucide-react";
import { AppShell } from "@/components/trader/app-shell";
import { SectionCard } from "@/components/trader/cards";
import { normalizeConfig, useSnapshot } from "@/components/trader/use-snapshot";
import { cn, inputClass } from "@/components/ui";
import type { AppSettings, MarketState, StrategyConfig } from "@/lib/types";
import { resolveAdaptiveMarket } from "@/lib/adaptive-market";

export default function StrategyPage() {
  const { snapshot, reload } = useSnapshot();
  const [config, setConfig] = useState<StrategyConfig | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pendingDirection, setPendingDirection] = useState<"buy" | "sell" | null>(null);
  const [globalLot, setGlobalLot] = useState(0.01);
  const [selectedLegs, setSelectedLegs] = useState<number[]>([]);
  const [actionError, setActionError] = useState("");
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!snapshot?.config || dirtyRef.current) return;
    setConfig(snapshot.config);
  }, [snapshot?.config]);

  useEffect(() => {
    if (!snapshot?.settings || dirtyRef.current) return;
    setSettings(snapshot.settings);
  }, [snapshot?.settings]);

  function replaceConfig(next: StrategyConfig) {
    dirtyRef.current = true;
    setDirty(true);
    setConfig(normalizeConfig(next));
  }

  function patchConfig(patch: Partial<StrategyConfig>) {
    if (!config) return;
    replaceConfig({ ...config, ...patch });
  }

  function requestDirectionChange(direction: "buy" | "sell") {
    if (!config || config.direction === direction || pendingDirection) return;
    setPendingDirection(direction);
  }

  async function confirmDirectionChange(direction: "buy" | "sell", stopLoss: number) {
    if (!config) return;
    const next = normalizeConfig({ ...config, direction, stopLoss });
    setPendingDirection(null);
    // Persist immediately so direction-switch clear runs now (do not wait for Save Setup).
    replaceConfig(next);
    setSaving(true);
    try {
      const response = await fetch("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next)
      });
      const data = (await response.json().catch(() => ({}))) as { error?: unknown };
      if (!response.ok) {
        setActionError(
          typeof data.error === "string"
            ? data.error
            : "Direction switch failed. Pending orders may not have cleared — check Settings → Logs."
        );
        return;
      }
      setActionError("");
      // Direction+SL already persisted via /api/config — do not leave dirty=true,
      // or a later Save Setup would re-clear pendings as a normal config save.
      dirtyRef.current = false;
      setDirty(false);
      await reload();
    } finally {
      setSaving(false);
    }
  }

  const currentPrice = snapshot?.tick ? snapshot.tick.last || (snapshot.tick.bid + snapshot.tick.ask) / 2 : undefined;

  function patchSettings(patch: Partial<AppSettings>) {
    if (!settings) return;
    dirtyRef.current = true;
    setDirty(true);
    setSettings({ ...settings, ...patch });
  }

  function updateLeg(index: number, patch: Partial<StrategyConfig["legs"][number]>) {
    if (!config) return;
    const legs = config.legs.map((leg, i) => (i === index ? { ...leg, ...patch } : leg));
    replaceConfig({ ...config, legs, maxLegs: legs.length });
  }

  function applyGlobalLot() {
    if (!config || !Number.isFinite(globalLot) || globalLot <= 0) return;
    const legs = config.legs.map((leg) => ({ ...leg, lotSize: globalLot }));
    replaceConfig({ ...config, legs, maxLegs: legs.length });
  }

  function toggleLegSelection(index: number) {
    setSelectedLegs((prev) => (prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index]));
  }

  function toggleSelectAllLegs() {
    if (!config) return;
    if (selectedLegs.length === config.legs.length) {
      setSelectedLegs([]);
    } else {
      setSelectedLegs(config.legs.map((_, i) => i));
    }
  }

  function setSelectedLegsEnabled(enabled: boolean) {
    if (!config || selectedLegs.length === 0) return;
    const selectedSet = new Set(selectedLegs);
    const legs = config.legs.map((leg, i) => (selectedSet.has(i) ? { ...leg, enabled } : leg));
    replaceConfig({ ...config, legs, maxLegs: legs.length });
    setSelectedLegs([]);
  }

  function addLeg() {
    if (!config) return;
    const previous = config.legs.at(-1);
    const legs = [...config.legs, { enabled: true, lotSize: previous?.lotSize ?? 0.01 }];
    replaceConfig({ ...config, legs, maxLegs: legs.length });
  }

  function removeLeg(index: number) {
    if (!config || config.legs.length <= 1) return;
    const legs = config.legs.filter((_, i) => i !== index);
    replaceConfig({ ...config, legs, maxLegs: legs.length });
  }

  async function saveConfig() {
    if (!config || !settings) return;
    const errors = validateStrategyConfig(config, settings);
    if (errors.length > 0) return;
    setSaving(true);
    try {
      const next = { ...config, maxLegs: config.legs.length };
      // A mode-only save must not trigger the config endpoint's order cleanup.
      if (JSON.stringify(next) !== JSON.stringify(snapshot?.config)) {
        const response = await fetch("/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
        if (!response.ok) throw new Error("Could not save strategy configuration.");
      }
      const response = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings) });
      if (!response.ok) throw new Error("Could not save adaptive mode settings.");
      dirtyRef.current = false;
      setDirty(false);
      await reload();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not save setup.");
    } finally {
      setSaving(false);
    }
  }

  const activeLegs = config?.legs.filter((leg) => leg.enabled).length ?? 0;
  const validationErrors = config && settings ? validateStrategyConfig(config, settings) : ["Configuration is loading"];
  const canSave = validationErrors.length === 0;
  const stopLossReady = Boolean(config && config.stopLoss > 0);
  const previewMarket = snapshot?.market && settings ? previewAdaptiveMarket(snapshot.market, settings) : snapshot?.market;
  const anchorPrice = config?.direction === "sell" ? previewMarket?.adaptiveLow : previewMarket?.adaptiveHigh;
  const gridStep = config && anchorPrice ? (config.gridType === "percentage" ? (anchorPrice * config.gridDistance) / 100 : config.gridDistance) : 0;

  return (
    <AppShell snapshot={snapshot} onRefresh={reload}>
      <div className="grid gap-3">
        {actionError && (
          <div className="sticky top-0 z-30 -mx-3 mb-1 border-b border-rose-300 bg-rose-50 px-3 py-2.5 text-rose-900 shadow-sm sm:-mx-0 sm:rounded-xl sm:border sm:px-4">
            <div className="flex items-start gap-2.5">
              <AlertTriangle size={18} className="mt-0.5 shrink-0 text-rose-700" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold uppercase tracking-wide text-rose-800">Error</div>
                <div className="mt-0.5 break-words text-sm font-semibold leading-5 text-rose-700">{actionError}</div>
              </div>
              <button
                type="button"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-rose-200 bg-white text-rose-700 transition hover:bg-rose-100"
                onClick={() => setActionError("")}
                aria-label="Dismiss error"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}
        {pendingDirection && config && (
          <DirectionSwitchStopLossModal
            direction={pendingDirection}
            currentPrice={currentPrice}
            initialStopLoss={config.stopLoss}
            onCancel={() => setPendingDirection(null)}
            onConfirm={(stopLoss) => confirmDirectionChange(pendingDirection, stopLoss)}
          />
        )}
        <SectionCard
          title="Strategy Setup"
          subtitle={dirty ? "Unsaved changes. Save setup to apply." : "Configure symbol, side, grid and active legs."}
          action={
            <button type="button" className="btn-primary disabled:cursor-not-allowed disabled:opacity-50" onClick={saveConfig} disabled={!config || saving || !canSave}>
              <Save size={16} /> {saving ? "Saving..." : "Save Setup"}
            </button>
          }
        >
          {config && settings && (
            <div className="grid gap-3">
              {validationErrors.length > 0 && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700">
                  {validationErrors[0]}
                </div>
              )}
              <div className="grid gap-3 xl:grid-cols-[1fr_1fr_1fr]">
                <div className="rounded-xl border border-line bg-white p-3">
                  <div className="mb-2 flex items-center gap-2 text-xs font-bold uppercase text-muted">
                    <Search size={16} /> Symbol
                  </div>
                  <SymbolSearchInput
                    value={config.symbol}
                    invalid={!config.symbol.trim()}
                    onChange={(symbol) => patchConfig({ symbol })}
                  />
                </div>

                <ControlGroup title="Direction">
                  <DirectionButtons value={config.direction} onChange={requestDirectionChange} />
                </ControlGroup>

                <ControlGroup title="Stop Loss">
                  <div className="grid gap-2">
                    <NumericInput value={config.stopLoss} onChange={(value) => patchConfig({ stopLoss: value })} invalid={config.stopLoss <= 0} className="h-10 rounded-lg" />
                    {!stopLossReady && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700">Required before trading starts</div>}
                  </div>
                </ControlGroup>
              </div>

              <ControlGroup title="Adaptive High / Low">
                <div className="grid gap-3 xl:grid-cols-[180px_1fr_1fr]">
                  <label className="grid gap-1.5 text-sm font-bold text-muted">
                    <span>Mode</span>
                    <select
                      className={cn(inputClass, "h-10 rounded-lg")}
                      value={settings.adaptiveHighLowMode}
                      onChange={(event) => patchSettings({ adaptiveHighLowMode: event.target.value as AppSettings["adaptiveHighLowMode"] })}
                    >
                      <option value="auto">Auto</option>
                      <option value="manual">Manual</option>
                    </select>
                  </label>
                  <label className="grid gap-1.5 text-sm font-bold text-muted">
                    <span>Manual High</span>
                    <AdaptiveNumberInput
                      value={settings.manualAdaptiveHigh ?? null}
                      disabled={settings.adaptiveHighLowMode !== "manual"}
                      invalid={settings.adaptiveHighLowMode === "manual" && !settings.manualAdaptiveHigh}
                      onChange={(manualAdaptiveHigh) => patchSettings({ manualAdaptiveHigh })}
                    />
                  </label>
                  <label className="grid gap-1.5 text-sm font-bold text-muted">
                    <span>Manual Low</span>
                    <AdaptiveNumberInput
                      value={settings.manualAdaptiveLow ?? null}
                      disabled={settings.adaptiveHighLowMode !== "manual"}
                      invalid={settings.adaptiveHighLowMode === "manual" && !settings.manualAdaptiveLow}
                      onChange={(manualAdaptiveLow) => patchSettings({ manualAdaptiveLow })}
                    />
                  </label>
                </div>
                <div className="mt-2 text-xs font-semibold text-muted">
                  Adaptive High: {previewMarket?.adaptiveHigh?.toFixed(2) ?? "-"} / Adaptive Low: {previewMarket?.adaptiveLow?.toFixed(2) ?? "-"}
                </div>
              </ControlGroup>

              <div className="grid gap-3 xl:grid-cols-2">
                <ControlGroup title="Grid">
                  <GridButtons value={config.gridType} onChange={(value) => patchConfig({ gridType: value as StrategyConfig["gridType"] })} />
                  <div className="mt-3">
                    <label className="text-sm font-bold text-muted">Distance</label>
                    <div className="relative mt-1">
                      <NumericInput value={config.gridDistance} onChange={(value) => patchConfig({ gridDistance: value })} invalid={config.gridDistance <= 0} className="h-10 rounded-lg pr-12" />
                      <span className="pointer-events-none absolute right-3 top-2.5 text-xs font-bold uppercase text-muted">
                        {config.gridType === "percentage" ? "%" : "pt"}
                      </span>
                    </div>
                  </div>
                </ControlGroup>

                <ControlGroup title="Take Profit">
                  <GridButtons value={config.takeProfitType} onChange={(value) => patchConfig({ takeProfitType: value as StrategyConfig["takeProfitType"] })} />
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="text-sm font-bold text-muted">Per Leg TP</label>
                      <div className="relative mt-1">
                        <NumericInput
                          value={config.individualTakeProfit}
                          onChange={(value) =>
                            patchConfig({
                              individualTakeProfit: value,
                              legs: config.legs.map((leg) => ({ ...leg, takeProfit: null }))
                            })
                          }
                          invalid={config.individualTakeProfit <= 0}
                          className="h-10 rounded-lg pr-12"
                        />
                        <span className="pointer-events-none absolute right-3 top-2.5 text-xs font-bold uppercase text-muted">{config.takeProfitType === "percentage" ? "%" : "pt"}</span>
                      </div>
                      {config.takeProfitType === "percentage" && <p className="mt-1 text-xs text-muted">Percentage of each leg's entry price.</p>}
                    </div>
                    <div>
                      <label className="text-sm font-bold text-muted">All Day Profit</label>
                      <div className="relative mt-1">
                        <NumericInput value={config.dailyTakeProfit} onChange={(value) => patchConfig({ dailyTakeProfit: value })} invalid={config.dailyTakeProfit < 0} className="h-10 rounded-lg pr-12" />
                        <span className="pointer-events-none absolute right-3 top-2.5 text-xs font-bold uppercase text-muted">USD</span>
                      </div>
                      <p className="mt-1 text-xs text-muted">0 = off. Hits target → clear pending + live, then stop new trades for the day.</p>
                    </div>
                  </div>
                </ControlGroup>
              </div>

              <SectionCard
                title="Leg Setup"
                subtitle={`${activeLegs} enabled of ${config.legs.length} legs`}
                action={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <div className="flex items-center overflow-hidden rounded-lg border border-line bg-white shadow-sm">
                      <span className="whitespace-nowrap border-r border-line bg-slate-50 px-2.5 py-2 text-xs font-bold uppercase tracking-wide text-muted">
                        All Lots
                      </span>
                      <button
                        type="button"
                        aria-label="Decrease lot size"
                        className="grid h-9 w-8 place-items-center text-sm font-bold text-ink transition hover:bg-slate-100"
                        onClick={() => setGlobalLot((v) => Math.max(0.01, Number(((Number.isFinite(v) ? v : 0.01) - 0.01).toFixed(2))))}
                      >
                        −
                      </button>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={Number.isFinite(globalLot) ? globalLot : ""}
                        onChange={(e) => setGlobalLot(Number(e.target.value))}
                        className={cn(
                          "h-9 w-20 border-x border-line bg-transparent px-1.5 text-center text-sm font-semibold tabular-nums text-ink outline-none",
                          globalLot <= 0 && "text-rose-600"
                        )}
                      />
                      <button
                        type="button"
                        aria-label="Increase lot size"
                        className="grid h-9 w-8 place-items-center text-sm font-bold text-ink transition hover:bg-slate-100"
                        onClick={() => setGlobalLot((v) => Number(((Number.isFinite(v) ? v : 0) + 0.01).toFixed(2)))}
                      >
                        +
                      </button>
                      <button
                        type="button"
                        className="h-9 whitespace-nowrap border-l border-line bg-slate-900 px-3 text-xs font-bold text-white transition hover:bg-slate-800 disabled:opacity-50"
                        onClick={applyGlobalLot}
                        disabled={!Number.isFinite(globalLot) || globalLot <= 0}
                      >
                        Apply All
                      </button>
                    </div>
                    <button type="button" className="btn-secondary h-9 w-full sm:w-auto" onClick={addLeg}>
                      <Plus size={16} /> Add Leg
                    </button>
                  </div>
                }
                className="overflow-hidden"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-slate-50 px-3 py-2">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-bold text-ink">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded border-slate-300 accent-slate-900"
                      checked={config.legs.length > 0 && selectedLegs.length === config.legs.length}
                      onChange={toggleSelectAllLegs}
                    />
                    <span>
                      {selectedLegs.length > 0
                        ? `${selectedLegs.length} of ${config.legs.length} selected`
                        : "Select legs to bulk enable / disable"}
                    </span>
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="h-8 rounded-lg border border-rose-300 bg-rose-50 px-3 text-xs font-bold text-rose-700 transition hover:bg-rose-600 hover:text-white disabled:opacity-40"
                      onClick={() => setSelectedLegsEnabled(false)}
                      disabled={selectedLegs.length === 0}
                    >
                      Disable Selected {selectedLegs.length > 0 ? `(${selectedLegs.length})` : ""}
                    </button>
                    <button
                      type="button"
                      className="h-8 rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-xs font-bold text-emerald-700 transition hover:bg-emerald-600 hover:text-white disabled:opacity-40"
                      onClick={() => setSelectedLegsEnabled(true)}
                      disabled={selectedLegs.length === 0}
                    >
                      Enable Selected {selectedLegs.length > 0 ? `(${selectedLegs.length})` : ""}
                    </button>
                  </div>
                </div>
                <div className="max-h-[520px] overflow-auto pr-1 sm:max-h-[360px] sm:pr-2">
                  <div className="grid gap-2 xl:grid-cols-2">
                    {config.legs.map((leg, index) => {
                      const sellSelected = config.direction === "sell";
                      const isSelected = selectedLegs.includes(index);
                      return (
                      <div key={index} className={cn("grid grid-cols-2 items-center gap-1.5 rounded-lg border px-2 py-1.5 transition sm:grid-cols-[auto_46px_64px_64px_minmax(66px,1fr)_minmax(66px,1fr)_auto_auto]", isSelected ? "border-slate-900 bg-slate-50" : leg.enabled ? (sellSelected ? "border-rose-300 bg-white" : "border-emerald-300 bg-white") : "border-line bg-white opacity-75")}>
                        <input
                          type="checkbox"
                          aria-label={`Select Leg ${index + 1}`}
                          className="h-4 w-4 cursor-pointer rounded border-slate-300 accent-slate-900"
                          checked={isSelected}
                          onChange={() => toggleLegSelection(index)}
                        />
                        <div className="whitespace-nowrap text-xs font-bold">Leg {index + 1}</div>
                        <div className="rounded-md border border-line bg-slate-50 px-1.5 py-1 sm:border-0 sm:bg-transparent sm:p-0">
                          <div className="text-[10px] font-bold uppercase leading-tight text-muted">Entry</div>
                          <div className="text-xs font-semibold tabular-nums">{formatLegPrice(config, anchorPrice, gridStep, index + 1)}</div>
                        </div>
                        <div className="rounded-md border border-line bg-slate-50 px-1.5 py-1 sm:border-0 sm:bg-transparent sm:p-0">
                          <div className="text-[10px] font-bold uppercase leading-tight text-muted">TP</div>
                          <div className={cn("text-xs font-semibold tabular-nums", config.direction === "sell" ? "text-rose-700" : "text-emerald-700")}>{formatLegTp(config, anchorPrice, gridStep, index + 1)}</div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-[10px] font-bold uppercase leading-tight text-muted">TP ({config.takeProfitType === "percentage" ? "%" : "pt"})</div>
                          <NumericInput
                            value={leg.takeProfit ?? config.individualTakeProfit}
                            onChange={(value) => updateLeg(index, { takeProfit: value })}
                            invalid={(leg.takeProfit ?? config.individualTakeProfit) <= 0}
                            step={config.takeProfitType === "percentage" ? 0.1 : 1}
                            min={config.takeProfitType === "percentage" ? 0.1 : 1}
                            className="h-8 rounded-md px-1.5 text-xs"
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="text-[10px] font-bold uppercase leading-tight text-muted">Lot</div>
                          <NumericInput value={leg.lotSize} onChange={(value) => updateLeg(index, { lotSize: value })} invalid={leg.lotSize <= 0} step={0.01} min={0.01} className="h-8 rounded-md px-1.5 text-xs" />
                        </div>
                        <button
                          type="button"
                          className={cn("h-8 min-w-16 rounded-md border px-2 text-xs font-bold transition", leg.enabled ? "border-emerald-600 bg-white text-emerald-700 shadow-sm" : "border-line bg-white text-ink hover:border-slate-400")}
                          onClick={() => updateLeg(index, { enabled: !leg.enabled })}
                        >
                          {leg.enabled ? "Enabled" : "Off"}
                        </button>
                        <button type="button" className="grid h-8 w-8 place-items-center rounded-md border border-rose-200 bg-rose-50 text-rose-600 transition hover:bg-rose-600 hover:text-white" onClick={() => removeLeg(index)}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                      );
                    })}
                  </div>
                </div>
              </SectionCard>
            </div>
          )}
        </SectionCard>
      </div>
    </AppShell>
  );
}

function ControlGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-white p-2.5">
      <div className="mb-1.5 text-xs font-bold uppercase text-muted">{title}</div>
      {children}
    </div>
  );
}

function SymbolSearchInput({
  value,
  invalid,
  onChange
}: {
  value: string;
  invalid?: boolean;
  onChange: (symbol: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const [options, setOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    function onDocClick(event: MouseEvent) {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const response = await fetch(`/api/mt5/symbols?q=${encodeURIComponent(query.trim())}`, { cache: "no-store" });
        const data = (await response.json().catch(() => ({}))) as { symbols?: string[] };
        setOptions(Array.isArray(data.symbols) ? data.symbols : []);
      } catch {
        setOptions(["XAUUSD", "XAUUSDm", "GOLD.i", "GOLD.i#"].filter((symbol) => !query.trim() || symbol.toUpperCase().includes(query.trim().toUpperCase())));
      } finally {
        setLoading(false);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, query]);

  function choose(symbol: string) {
    onChange(symbol.trim());
    setQuery(symbol.trim());
    setOpen(false);
  }

  return (
    <div ref={boxRef} className="relative">
      <input
        className={cn(
          "h-11 w-full rounded-lg border bg-white px-3 text-base font-semibold outline-none transition focus:ring-2",
          invalid ? "border-rose-300 focus:border-rose-500 focus:ring-rose-100" : "border-line focus:border-blue-500 focus:ring-blue-100"
        )}
        value={query}
        placeholder="Search MT5 symbol (e.g. XAUUSD)"
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          onChange(next.trim());
          setOpen(true);
        }}
      />
      {open && (
        <div className="absolute z-30 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-line bg-white shadow-lg">
          {loading && <div className="px-3 py-2 text-xs font-semibold text-muted">Searching MT5 symbols…</div>}
          {!loading && options.length === 0 && <div className="px-3 py-2 text-xs font-semibold text-muted">No symbols found</div>}
          {options.map((symbol) => (
            <button
              key={symbol}
              type="button"
              className={cn(
                "flex w-full items-center justify-between px-3 py-2 text-left text-sm font-semibold hover:bg-slate-50",
                symbol === value && "bg-blue-50 text-blue-700"
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(symbol)}
            >
              <span>{symbol}</span>
              {symbol.toUpperCase() === "XAUUSD" && <span className="text-[10px] font-bold uppercase text-muted">Default</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function DirectionButtons({ value, onChange }: { value: string; onChange: (value: "buy" | "sell") => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <button type="button" className={cn("choice-btn h-10", value === "buy" && "border-emerald-600 text-emerald-700 ring-2 ring-emerald-100 dark-buy-active")} onClick={() => onChange("buy")}>
        {value === "buy" ? <Check size={16} /> : <ArrowUp size={16} />} Buy
      </button>
      <button type="button" className={cn("choice-btn h-10", value === "sell" && "border-rose-600 text-rose-700 ring-2 ring-rose-100 dark-sell-active")} onClick={() => onChange("sell")}>
        {value === "sell" ? <Check size={16} /> : <ArrowDown size={16} />} Sell
      </button>
    </div>
  );
}

const STOP_LOSS_QUICK_OFFSETS = [100, 200, 300, 500] as const;

function DirectionSwitchStopLossModal({
  direction,
  currentPrice,
  initialStopLoss,
  onCancel,
  onConfirm
}: {
  direction: "buy" | "sell";
  currentPrice?: number;
  initialStopLoss: number;
  onCancel: () => void;
  onConfirm: (stopLoss: number) => void;
}) {
  const [text, setText] = useState(initialStopLoss > 0 ? String(initialStopLoss) : "");
  const [error, setError] = useState("");
  const stopLoss = Number(text);
  const sideLabel = direction === "buy" ? "BUY" : "SELL";
  const hint =
    direction === "buy"
      ? currentPrice
        ? `BUY mode: Stop Loss must be below current price (${currentPrice.toFixed(2)}).`
        : "BUY mode: Stop Loss must be below entry/market price."
      : currentPrice
        ? `SELL mode: Stop Loss must be above current price (${currentPrice.toFixed(2)}).`
        : "SELL mode: Stop Loss must be above entry/market price.";

  function applyQuickStopLoss(offset: number) {
    if (!currentPrice || !Number.isFinite(currentPrice)) {
      setError("Current price not available for quick Stop Loss.");
      return;
    }
    const next = direction === "buy" ? currentPrice - offset : currentPrice + offset;
    if (next <= 0) {
      setError("Stop Loss must be greater than 0.");
      return;
    }
    setText(String(Number(next.toFixed(2))));
    setError("");
  }

  function submit() {
    if (!Number.isFinite(stopLoss) || stopLoss <= 0) {
      setError("Enter a valid Stop Loss price greater than 0.");
      return;
    }
    if (currentPrice) {
      if (direction === "buy" && stopLoss >= currentPrice) {
        setError(`Stop Loss must be below current price ${currentPrice.toFixed(2)}.`);
        return;
      }
      if (direction === "sell" && stopLoss <= currentPrice) {
        setError(`Stop Loss must be above current price ${currentPrice.toFixed(2)}.`);
        return;
      }
    }
    setError("");
    onConfirm(stopLoss);
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 px-4 py-6 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border border-line bg-white p-4 text-ink shadow-2xl">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "grid h-10 w-10 shrink-0 place-items-center rounded-lg border",
              direction === "buy" ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-rose-200 bg-rose-50 text-rose-700"
            )}
          >
            {direction === "buy" ? <ArrowUp size={22} /> : <ArrowDown size={22} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-base font-bold">Switch to {sideLabel}</div>
            <div className="mt-1 text-sm font-medium leading-6 text-muted">Set Stop Loss, then press OK. Save Setup still applies the change to MT5.</div>
          </div>
          <button
            type="button"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 hover:text-ink"
            onClick={onCancel}
            aria-label="Cancel direction switch"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 grid gap-2">
          <label className="text-xs font-bold uppercase text-muted">Stop Loss Price</label>
          <div className="flex flex-wrap gap-1.5">
            {STOP_LOSS_QUICK_OFFSETS.map((offset) => {
              const label = direction === "buy" ? `-${offset}` : `+${offset}`;
              return (
                <button
                  key={offset}
                  type="button"
                  className={cn(
                    "h-8 min-w-[3.25rem] rounded-md border px-2 text-xs font-bold transition disabled:opacity-50",
                    direction === "buy"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                      : "border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
                  )}
                  disabled={!currentPrice}
                  onClick={() => applyQuickStopLoss(offset)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <input
            autoFocus
            className={cn(
              "h-11 w-full rounded-lg border bg-white px-3 text-base font-semibold outline-none transition focus:ring-2",
              error ? "border-rose-300 focus:border-rose-500 focus:ring-rose-100" : "border-line focus:border-ink focus:ring-slate-200"
            )}
            inputMode="decimal"
            placeholder="Enter stop loss"
            value={text}
            onChange={(event) => {
              const next = event.target.value;
              if (!/^\d*\.?\d*$/.test(next)) return;
              setText(next);
              setError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
              if (event.key === "Escape") onCancel();
            }}
          />
          <div className="text-xs font-semibold text-muted">{hint}</div>
          {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">{error}</div>}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2">
          <button type="button" className="h-10 rounded-lg border border-line bg-white px-4 text-sm font-bold text-ink transition hover:bg-slate-50" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={cn(
              "h-10 rounded-lg px-4 text-sm font-bold text-white shadow-sm transition",
              direction === "buy" ? "border border-emerald-600 bg-emerald-600 hover:bg-emerald-700" : "border border-rose-600 bg-rose-600 hover:bg-rose-700"
            )}
            onClick={submit}
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

function GridButtons({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <button type="button" className={cn("choice-btn h-10", value === "points" && "border-ink text-ink ring-2 ring-slate-200 dark-neutral-active")} onClick={() => onChange("points")}>
        {value === "points" ? <Check size={16} /> : <Target size={16} />} Point
      </button>
      <button type="button" className={cn("choice-btn h-10", value === "percentage" && "border-ink text-ink ring-2 ring-slate-200 dark-neutral-active")} onClick={() => onChange("percentage")}>
        {value === "percentage" ? <Check size={16} /> : <Percent size={16} />} Percentage
      </button>
    </div>
  );
}

function formatLegPrice(config: StrategyConfig, anchor: number | undefined, step: number, legNumber: number) {
  if (!anchor || !step) return "-";
  const price = config.direction === "sell" ? anchor + legNumber * step : anchor - legNumber * step;
  return price.toFixed(2);
}

function formatLegTp(config: StrategyConfig, anchor: number | undefined, step: number, legNumber: number) {
  if (!anchor || !step) return "-";
  const entry = config.direction === "sell" ? anchor + legNumber * step : anchor - legNumber * step;
  const tp = config.direction === "sell" ? entry - takeProfitDistance(config, entry, legNumber) : entry + takeProfitDistance(config, entry, legNumber);
  return tp.toFixed(2);
}

function NumericInput({
  value,
  onChange,
  className,
  invalid,
  step,
  min
}: {
  value: number;
  onChange: (value: number) => void;
  className?: string;
  invalid?: boolean;
  step?: number;
  min?: number;
}) {
  const [text, setText] = useState(String(value));
  const lastValue = useRef(value);

  useEffect(() => {
    if (lastValue.current === value) return;
    lastValue.current = value;
    setText(String(value));
  }, [value]);

  function update(next: string) {
    if (!/^\d*\.?\d*$/.test(next)) return;
    setText(next);
    if (next === "" || next === ".") return;
    const parsed = Number(next);
    if (Number.isFinite(parsed)) {
      lastValue.current = parsed;
      onChange(parsed);
    }
  }

  function normalize() {
    if (text === "" || text === ".") {
      setText(String(value));
      return;
    }
    const parsed = Number(text);
    if (Number.isFinite(parsed)) setText(String(parsed));
  }

  return (
    <input
      type={step !== undefined ? "number" : "text"}
      step={step}
      min={min}
      className={cn(inputClass, invalid && "border-rose-300 focus:border-rose-500 focus:ring-rose-100", className)}
      inputMode="decimal"
      value={text}
      onBlur={normalize}
      onChange={(event) => update(event.target.value)}
    />
  );
}

function AdaptiveNumberInput({
  value,
  onChange,
  disabled,
  invalid
}: {
  value: number | null;
  onChange: (value: number | null) => void;
  disabled?: boolean;
  invalid?: boolean;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const lastValue = useRef(value);

  useEffect(() => {
    if (lastValue.current === value) return;
    lastValue.current = value;
    setText(value === null ? "" : String(value));
  }, [value]);

  function update(next: string) {
    if (!/^\d*\.?\d*$/.test(next)) return;
    setText(next);
    if (next === "" || next === ".") {
      lastValue.current = null;
      onChange(null);
      return;
    }
    const parsed = Number(next);
    if (Number.isFinite(parsed)) {
      lastValue.current = parsed;
      onChange(parsed);
    }
  }

  function normalize() {
    if (text === ".") {
      setText("");
      onChange(null);
      return;
    }
    const parsed = Number(text);
    if (text !== "" && Number.isFinite(parsed)) setText(String(parsed));
  }

  return (
    <input
      className={cn(inputClass, "h-10 rounded-lg", invalid && "border-rose-300 focus:border-rose-500 focus:ring-rose-100")}
      disabled={disabled}
      inputMode="decimal"
      value={text}
      onBlur={normalize}
      onChange={(event) => update(event.target.value)}
    />
  );
}

function previewAdaptiveMarket(market: MarketState, settings: AppSettings) {
  try {
    return resolveAdaptiveMarket(market, settings);
  } catch {
    return market;
  }
}

function validateStrategyConfig(config: StrategyConfig, settings: AppSettings) {
  const errors: string[] = [];
  if (!config.symbol.trim()) errors.push("Symbol is required.");
  if (config.gridDistance <= 0) errors.push("Grid distance must be greater than 0.");
  if (config.individualTakeProfit <= 0) errors.push("Per leg TP must be greater than 0.");
  config.legs.forEach((leg, index) => {
    if (leg.takeProfit !== undefined && leg.takeProfit !== null && !(leg.takeProfit > 0)) {
      errors.push(`Leg ${index + 1} TP must be greater than 0.`);
    }
  });
  if (config.stopLoss <= 0) errors.push("Stop loss price must be greater than 0.");
  if (!config.legs.some((leg) => leg.enabled)) errors.push("At least one leg must be enabled.");
  const invalidLeg = config.legs.findIndex((leg) => leg.lotSize <= 0);
  if (invalidLeg >= 0) errors.push(`Leg ${invalidLeg + 1} lot size must be greater than 0.`);
  if (settings.adaptiveHighLowMode === "manual") {
    if (!settings.manualAdaptiveHigh) errors.push("Manual adaptive high is required.");
    if (!settings.manualAdaptiveLow) errors.push("Manual adaptive low is required.");
    if (settings.manualAdaptiveHigh && settings.manualAdaptiveLow && settings.manualAdaptiveHigh <= settings.manualAdaptiveLow) {
      errors.push("Manual adaptive high must be greater than manual adaptive low.");
    }
  }
  return errors;
}

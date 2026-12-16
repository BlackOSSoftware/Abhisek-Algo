"use client";

import { AlertTriangle, FileText, RefreshCw, Save, Settings as SettingsIcon, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/trader/app-shell";
import { SectionCard } from "@/components/trader/cards";
import { cn } from "@/components/ui";
import { useSnapshot } from "@/components/trader/use-snapshot";
import type { AppSettings } from "@/lib/types";

type LogKind = "errors" | "trades" | "all";
type LogRow = { id: number; type: string; payload: string; created_at: string };

export default function SettingsPage() {
  const { snapshot, reload } = useSnapshot();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [cleanMessage, setCleanMessage] = useState("");
  const [actionError, setActionError] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const [logKind, setLogKind] = useState<LogKind>("errors");
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsMeta, setLogsMeta] = useState("");

  useEffect(() => {
    if (snapshot?.settings && !dirty) setSettings(snapshot.settings);
  }, [snapshot?.settings, dirty]);

  function update(patch: Partial<AppSettings>) {
    if (!value) return;
    const next = { ...value, ...patch };
    setSettings(next);
    setDirty(true);
    setSaved(false);
    void persistSettings(next);
  }

  async function persistSettings(next: AppSettings) {
    setSaving(true);
    setSaved(false);
    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next)
      });
      if (!response.ok) {
        setActionError("Could not save settings. Please try again.");
        return;
      }
      setActionError("");
      setDirty(false);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1200);
      await reload();
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    if (!value || !dirty) return;
    await persistSettings(value);
  }

  async function cleanRuntimeState() {
    if (cleaning) return;
    const confirmed = window.confirm(
      "Clean local runtime database? Strategy config and settings will stay, but positions, intents, events, tick, market snapshot, broker snapshot, and entry gate will be cleared."
    );
    if (!confirmed) return;
    setCleaning(true);
    setCleanMessage("");
    const response = await fetch("/api/maintenance/clean-runtime", { method: "POST" });
    if (response.ok) {
      const result = (await response.json()) as { counts?: { positions: number; intents: number; events: number; reservations: number } };
      const counts = result.counts;
      setCleanMessage(
        counts
          ? `Cleaned ${counts.positions} positions, ${counts.intents} intents, ${counts.events} events, ${counts.reservations} reservations.`
          : "Runtime database cleaned."
      );
      await reload();
    } else {
      setCleanMessage("Clean failed. Please try again after stopping the launcher.");
    }
    setCleaning(false);
  }

  async function loadLogs(kind: LogKind = logKind) {
    setLogsLoading(true);
    try {
      const response = await fetch(`/api/logs?kind=${kind}&limit=150`, { cache: "no-store" });
      if (!response.ok) {
        setLogsMeta("Could not load logs.");
        setLogs([]);
        return;
      }
      const result = (await response.json()) as {
        logs?: LogRow[];
        enabled?: boolean;
        mt5UnhealthyPause?: { active?: boolean; message?: string };
      };
      setLogs(result.logs ?? []);
      const pause = result.mt5UnhealthyPause?.active ? ` | MT5 pause: ${result.mt5UnhealthyPause.message ?? "active"}` : "";
      setLogsMeta(`Engine ${result.enabled ? "ON" : "OFF"}${pause} | ${result.logs?.length ?? 0} rows`);
    } finally {
      setLogsLoading(false);
    }
  }

  async function openLogs() {
    setLogsOpen(true);
    await loadLogs(logKind);
  }

  const value = settings ?? snapshot?.settings;

  return (
    <AppShell snapshot={snapshot} onRefresh={reload}>
      <div className="grid gap-4">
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
        <SectionCard
          title="Settings"
          subtitle={dirty ? "Unsaved changes. Click Save to apply." : saved ? "Settings saved." : "Toggles auto-save. You can also press Save anytime."}
          action={
            <button
              type="button"
              className={cn(
                "btn-primary disabled:cursor-not-allowed disabled:opacity-50",
                !dirty && !saving && saved && "border-emerald-600 bg-emerald-600 hover:bg-emerald-700"
              )}
              onClick={save}
              disabled={saving || !dirty}
            >
              <Save size={16} />
              {saving ? "Saving..." : saved ? "Saved" : "Save"}
            </button>
          }
        >
          <div className="grid gap-3">
            <div className="flex items-center gap-3 rounded-lg border border-line bg-white p-3">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700">
                <SettingsIcon size={18} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold text-ink">MT5 Order Sync</div>
                <div className="text-xs font-semibold text-muted">Choose whether saved strategy changes should update live and pending MT5 orders.</div>
              </div>
              <button
                type="button"
                className={cn(
                  "flex h-9 min-w-24 items-center justify-center rounded-lg border px-3 text-xs font-bold transition",
                  dirty ? "border-ink bg-white text-ink hover:bg-slate-100" : saved ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-line bg-slate-50 text-muted"
                )}
                onClick={save}
                disabled={saving || !dirty}
              >
                <Save size={14} className="mr-1" />
                {saving ? "Saving" : saved ? "Saved" : "Save"}
              </button>
            </div>

            <SettingCheck
              checked={Boolean(value?.tickExecutionEnabled)}
              label="Auto-sync strategy to MT5"
              text="When ON, saved strategy changes update MT5 pending orders and open position SL/TP. When OFF, settings change only on the dashboard."
              onChange={(checked) => update({ tickExecutionEnabled: checked })}
            />
            <div className="mt-2 rounded-lg border border-line bg-slate-50 px-3 py-2 text-xs font-bold uppercase text-muted">Engine Disable button only</div>
            <SettingCheck
              checked={Boolean(value?.disableClearPendingOrders)}
              label="On Disable: clear pending orders"
              text="Used only when you click Disable. Cancels buy/sell limit orders. Does not control BUY/SELL switch."
              onChange={(checked) => update({ disableClearPendingOrders: checked })}
            />
            <SettingCheck
              checked={Boolean(value?.disableCloseLivePositions)}
              label="On Disable: close live positions"
              text="Used only when you click Disable. Closes open MT5 positions. Keep OFF to leave live trades open."
              onChange={(checked) => update({ disableCloseLivePositions: checked })}
            />
            <div className="mt-2 rounded-lg border border-line bg-slate-50 px-3 py-2 text-xs font-bold uppercase text-muted">BUY / SELL direction switch (dashboard BUY↔SELL buttons)</div>
            <SettingCheck
              checked={Boolean(value?.directionSwitchClearPendingOrders)}
              label="On direction switch: clear pending"
              text="This is the BUY↔SELL setting. When ON, pending buy/sell limits are cancelled on direction change. Turn OFF to keep pending limits."
              onChange={(checked) => update({ directionSwitchClearPendingOrders: checked })}
            />
            <SettingCheck
              checked={Boolean(value?.directionSwitchCloseLivePositions)}
              label="On direction switch: close live positions"
              text="This is the BUY↔SELL setting. Only if ON, filled open positions are closed on direction change. Mode-switch setting below does NOT control this."
              onChange={(checked) => update({ directionSwitchCloseLivePositions: checked })}
            />
            <div className="mt-2 rounded-lg border border-line bg-slate-50 px-3 py-2 text-xs font-bold uppercase text-muted">Auto / Manual mode switch (not BUY/SELL)</div>
            <SettingCheck
              checked={Boolean(value?.modeSwitchClearPendingOrders)}
              label="On mode switch: clear pending"
              text="Only for Auto/Manual mode changes. Does NOT run when you press BUY/SELL."
              onChange={(checked) => update({ modeSwitchClearPendingOrders: checked })}
            />
            <SettingCheck
              checked={Boolean(value?.modeSwitchCloseLivePositions)}
              label="On mode switch: close live positions"
              text="Only for Auto/Manual mode changes. Does NOT control BUY↔SELL direction switch."
              onChange={(checked) => update({ modeSwitchCloseLivePositions: checked })}
            />
          </div>
        </SectionCard>

        <SectionCard title="Logs" subtitle="Errors and trades stay longer. Noise logs auto-clear. Open anytime to verify what the system did.">
          <div className="flex flex-col gap-3 rounded-lg border border-line bg-white p-4 sm:flex-row sm:items-center">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-blue-200 bg-blue-50 text-blue-700">
              <FileText size={18} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-ink">System activity log</div>
              <div className="text-xs font-semibold text-muted">
                Check every worker error, engine pause/resume, and trade place/close. Noise logs auto-clear; errors and trades are kept longer.
              </div>
            </div>
            <button
              type="button"
              className="flex h-10 min-w-32 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 px-3 text-xs font-bold text-blue-700 transition hover:bg-blue-100"
              onClick={openLogs}
            >
              <FileText size={14} className="mr-1" />
              Open Logs
            </button>
          </div>
        </SectionCard>

        <SectionCard title="Database" subtitle="Prepare a clean local database snapshot without changing strategy settings.">
          <div className="flex flex-col gap-3 rounded-lg border border-line bg-white p-4 sm:flex-row sm:items-center">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-rose-200 bg-rose-50 text-rose-700">
              <Trash2 size={18} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-ink">Clean runtime data</div>
              <div className="text-xs font-semibold text-muted">
                Keeps config and settings. Clears local orders history, logs, market snapshots, entry gate, and disables trading locally.
              </div>
              {cleanMessage ? <div className="mt-2 text-xs font-bold text-emerald-700">{cleanMessage}</div> : null}
            </div>
            <button
              type="button"
              className="flex h-10 min-w-32 items-center justify-center rounded-lg border border-rose-200 bg-rose-50 px-3 text-xs font-bold text-rose-700 transition hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-60"
              onClick={cleanRuntimeState}
              disabled={cleaning}
            >
              <Trash2 size={14} className="mr-1" />
              {cleaning ? "Cleaning" : "Clean DB"}
            </button>
          </div>
        </SectionCard>
      </div>

      {logsOpen ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
          <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-white shadow-xl">
            <div className="flex items-center gap-3 border-b border-line px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold text-ink">System Logs</div>
                <div className="text-xs font-semibold text-muted">{logsMeta || "Errors and trades"}</div>
              </div>
              <div className="flex gap-1 rounded-lg border border-line bg-slate-50 p-1">
                {(["errors", "trades", "all"] as LogKind[]).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    className={cn(
                      "rounded-md px-3 py-1.5 text-xs font-bold capitalize",
                      logKind === kind ? "bg-white text-ink shadow-sm" : "text-muted hover:text-ink"
                    )}
                    onClick={() => {
                      setLogKind(kind);
                      void loadLogs(kind);
                    }}
                  >
                    {kind}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="grid h-9 w-9 place-items-center rounded-lg border border-line text-muted hover:bg-slate-50"
                onClick={() => void loadLogs(logKind)}
                disabled={logsLoading}
                title="Refresh"
              >
                <RefreshCw size={14} className={logsLoading ? "animate-spin" : undefined} />
              </button>
              <button
                type="button"
                className="grid h-9 w-9 place-items-center rounded-lg border border-line text-muted hover:bg-slate-50"
                onClick={() => setLogsOpen(false)}
                title="Close"
              >
                <X size={14} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-3">
              {logs.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line p-6 text-center text-sm font-semibold text-muted">
                  {logsLoading ? "Loading logs..." : "No logs in this filter."}
                </div>
              ) : (
                <div className="grid gap-2">
                  {logs.map((row) => {
                    let summary = "";
                    try {
                      const payload = JSON.parse(row.payload) as Record<string, unknown>;
                      summary = String(payload.reason ?? payload.message ?? payload.error ?? "");
                    } catch {
                      summary = row.payload.slice(0, 180);
                    }
                    return (
                      <div key={row.id} className="rounded-lg border border-line bg-slate-50 px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                          <span className="text-ink">#{row.id}</span>
                          <span className="rounded bg-white px-2 py-0.5 text-slate-700">{row.type}</span>
                          <span className="text-muted">{formatLogTime(row.created_at)}</span>
                        </div>
                        {summary ? <div className="mt-1 text-xs font-semibold text-slate-700">{summary}</div> : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </AppShell>
  );
}

function formatLogTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true });
}

function SettingCheck({ checked, label, text, onChange }: { checked: boolean; label: string; text: string; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-line bg-white p-4 transition hover:bg-slate-50">
      <input className="h-5 w-5 accent-emerald-600" type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="min-w-0">
        <span className="block text-sm font-bold text-ink">{label}</span>
        <span className="block text-xs font-semibold text-muted">{text}</span>
      </span>
    </label>
  );
}

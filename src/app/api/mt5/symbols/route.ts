import { NextResponse } from "next/server";
import { Mt5Adapter } from "@/server/mt5-adapter";

export const dynamic = "force-dynamic";

const adapter = new Mt5Adapter();
const FALLBACK_SYMBOLS = ["XAUUSD", "XAUUSDm", "XAUUSD.", "GOLD.i", "GOLD.i#", "GOLDm", "GAUUSD.i#"];

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  try {
    const symbols = await adapter.symbols(query);
    const merged = uniqueSymbols([...(symbols.length ? symbols : FALLBACK_SYMBOLS), ...FALLBACK_SYMBOLS.filter((symbol) => !query || symbol.toUpperCase().includes(query.toUpperCase()))]);
    return NextResponse.json({ ok: true, symbols: merged.slice(0, 200) });
  } catch (error) {
    const filtered = FALLBACK_SYMBOLS.filter((symbol) => !query || symbol.toUpperCase().includes(query.toUpperCase()));
    return NextResponse.json({
      ok: true,
      symbols: filtered,
      warning: error instanceof Error ? error.message : String(error)
    });
  }
}

function uniqueSymbols(values: string[]) {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const value of values) {
    const key = value.toUpperCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    rows.push(value);
  }
  return rows;
}

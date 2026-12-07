import { NextResponse } from "next/server";
import { store } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const kindParam = url.searchParams.get("kind") ?? "all";
  const kind = kindParam === "errors" || kindParam === "trades" || kindParam === "all" ? kindParam : "all";
  const limit = Number(url.searchParams.get("limit") ?? 100);
  const logs = store.listLogs(kind, Number.isFinite(limit) ? limit : 100);
  const pause = store.getMt5UnhealthyPause();
  return NextResponse.json({
    ok: true,
    kind,
    enabled: store.getEnabled(),
    mt5UnhealthyPause: pause,
    logs
  });
}

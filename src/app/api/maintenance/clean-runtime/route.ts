import { NextResponse } from "next/server";
import { store } from "@/server/db";

export const dynamic = "force-dynamic";

export async function POST() {
  const counts = store.cleanRuntimeState();
  return NextResponse.json({ ok: true, counts });
}

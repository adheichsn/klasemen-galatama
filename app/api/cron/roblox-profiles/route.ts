import { NextRequest, NextResponse } from "next/server";
import { refreshStaleRobloxProfiles } from "@/lib/roblox-refresh";
import { logServerFailure } from "@/lib/server-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  // Never silently expose an unprotected maintenance endpoint.
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`)
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  try {
    const result = await refreshStaleRobloxProfiles(20);
    return NextResponse.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logServerFailure("roblox-refresh-cron", error);
    return NextResponse.json(
      { error: "Profile refresh unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

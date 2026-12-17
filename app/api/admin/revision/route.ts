import { NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth";
import { getArenaRevision } from "@/lib/db";
import { logServerFailure } from "@/lib/server-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0" };

/** Lightweight, authenticated version probe for concurrent admin browsers. */
export async function GET() {
  if (!(await isAdminAuthenticated()))
    return NextResponse.json(
      { error: "Login diperlukan" },
      { status: 401, headers },
    );
  try {
    return NextResponse.json(
      { revision: await getArenaRevision() },
      { headers },
    );
  } catch (error) {
    logServerFailure("admin-revision", error);
    return NextResponse.json(
      { error: "Database tidak tersedia" },
      { status: 503, headers },
    );
  }
}

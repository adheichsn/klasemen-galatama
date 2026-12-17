import { NextRequest, NextResponse } from "next/server";
import { getPublishedEventRevision } from "@/lib/db";
import { validPublicEventId } from "@/lib/public-changes";
import { logServerFailure } from "@/lib/server-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
};

/** Only exposes a global revision for an event that is currently public.
 * No scores, internal roster, identities, or private drafts leave the server. */
export async function GET(request: NextRequest) {
  const eventId = request.nextUrl.searchParams.get("eventId");
  if (!validPublicEventId(eventId))
    return NextResponse.json(
      { error: "Event tidak valid" },
      { status: 400, headers },
    );
  try {
    const version = await getPublishedEventRevision(eventId);
    if (version === null)
      return NextResponse.json({ unavailable: true }, { status: 404, headers });
    return NextResponse.json({ version }, { headers });
  } catch (error) {
    logServerFailure("public-revision", error);
    return NextResponse.json(
      { error: "Sinkronisasi belum tersedia" },
      { status: 503, headers },
    );
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getCalendar, setTimeZone } from "../../../../../../src/server/modules/scheduling/calendar-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getCalendar(session, id, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await setTimeZone(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

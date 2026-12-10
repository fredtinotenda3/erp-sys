import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createRouting, listRoutings } from "../../../../../src/server/modules/scheduling/calendar-service";

// ?productItemId=
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listRoutings(session, req.nextUrl.searchParams.get("productItemId") ?? "") });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createRouting(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

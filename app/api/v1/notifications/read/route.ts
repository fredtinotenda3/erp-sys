import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { markNotificationsRead } from "../../../../../src/server/modules/approvals/notification-service";

// Body: { all: true } or { ids: [...] } -- only the caller's own notifications.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await markNotificationsRead(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

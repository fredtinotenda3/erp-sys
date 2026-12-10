import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getMyNotificationPreferences, setMyNotificationPreferences } from "../../../../../src/server/modules/approvals/notification-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await getMyNotificationPreferences(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { emailNotifications: boolean } -- the caller's own preference only.
export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await setMyNotificationPreferences(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

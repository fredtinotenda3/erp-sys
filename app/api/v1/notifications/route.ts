import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { listMyNotifications } from "../../../../src/server/modules/approvals/notification-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listMyNotifications(session, { unreadOnly: p.get("unreadOnly") === "true", limit: p.get("limit") ? Number(p.get("limit")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

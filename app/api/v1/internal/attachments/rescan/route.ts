import { NextRequest, NextResponse } from "next/server";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { isInternalJobAuthorized } from "../../../../../../src/server/shared/internal-jobs";
import { rescanAttachments } from "../../../../../../src/server/modules/attachments/attachment-service";

// Internal job, for a scheduler (cron): Authorization: Bearer $INTERNAL_JOB_SECRET. No user session.
// Answers 404 to anything else, so the endpoint isn't discoverable.
export async function POST(req: NextRequest) {
  if (!isInternalJobAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
  }
  try {
    const limit = Number(req.nextUrl.searchParams.get("limit")) || undefined;
    return NextResponse.json({ data: await rescanAttachments({ limit }) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { listApprovals, requestApproval } from "../../../../src/server/modules/approvals/approval-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listApprovals(session, { status: p.get("status") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { entityType, entityId, note? }. Idempotent: returns the open request if one exists.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await requestApproval(session, await req.json()) }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

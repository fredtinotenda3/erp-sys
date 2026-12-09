import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { setApprovalPolicy } from "../../../../../src/server/modules/approvals/approval-service";

// Owner only. Body: { isActive, minAmount?, currency? } -- a threshold applies only to documents in its currency.
export async function PUT(req: NextRequest, { params }: { params: Promise<{ entityType: string }> }) {
  try {
    const session = await requireSession(req);
    const { entityType } = await params;
    return NextResponse.json({ data: await setApprovalPolicy(session, entityType, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

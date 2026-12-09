import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { decideApproval } from "../../../../../../src/server/modules/approvals/approval-service";

// Body: { decision: "approve" | "reject", note? } -- never on your own request.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await decideApproval(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

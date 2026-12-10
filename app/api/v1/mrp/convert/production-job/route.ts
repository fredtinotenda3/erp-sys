import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { convertToProductionJob } from "../../../../../../src/server/modules/planning/mrp-service";

// Body: { clientRequestId, branchId, productItemId, plannedQty, plannedStart?, plannedEnd? }
// 201 for a new record, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await convertToProductionJob(session, await req.json());
    return NextResponse.json({ data: result.job, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

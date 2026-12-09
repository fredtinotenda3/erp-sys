import { NextRequest, NextResponse } from "next/server";
import { allocatePayment } from "../../../../../../src/server/modules/receivables/payment-service";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";

// 201 for a new allocation, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const result = await allocatePayment(session, id, await req.json());
    return NextResponse.json({ data: result.payment, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { convertToPurchaseOrder } from "../../../../../../src/server/modules/planning/mrp-service";

// Body: { clientRequestId, branchId, supplierId, currency, requestedDeliveryDate?, lines: [{ itemId, quantity, unitPrice }], notes? }
// 201 for a new record, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await convertToPurchaseOrder(session, await req.json());
    return NextResponse.json({ data: result.purchaseOrder, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

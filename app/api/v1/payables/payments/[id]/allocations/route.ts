import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { allocateSupplierPayment } from "../../../../../../../src/server/modules/payables/supplier-payment-service";

// { clientRequestId, supplierInvoiceId, amount } -- 201 new, 200 + replayed for a retry.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const result = await allocateSupplierPayment(session, id, await req.json());
    return NextResponse.json({ data: result.payment, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

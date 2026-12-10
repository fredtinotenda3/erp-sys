import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { recordSupplierPayment } from "../../../../../../../src/server/modules/payables/supplier-payment-service";

// { paidOn?, allocations? } -- assigns PAY-; 409 APPROVAL_REQUIRED when the organization's policy applies.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await recordSupplierPayment(session, id, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

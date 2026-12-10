import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { voidSupplierPayment } from "../../../../../../../src/server/modules/payables/supplier-payment-service";

// { reason } -- releases every allocation.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await voidSupplierPayment(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

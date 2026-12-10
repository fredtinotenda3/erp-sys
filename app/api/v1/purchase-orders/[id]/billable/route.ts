import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getBillablePurchaseOrderLines } from "../../../../../../src/server/modules/payables/supplier-invoice-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getBillablePurchaseOrderLines(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

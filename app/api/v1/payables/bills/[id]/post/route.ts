import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { postBill } from "../../../../../../../src/server/modules/payables/supplier-invoice-service";

// { invoiceDate?, dueDate? } -- assigns BILL-; 409 APPROVAL_REQUIRED when the organization's policy applies.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await postBill(session, id, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

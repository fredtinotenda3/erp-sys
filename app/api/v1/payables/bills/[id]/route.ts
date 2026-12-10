import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getBill, updateBillDraft } from "../../../../../../src/server/modules/payables/supplier-invoice-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getBill(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Drafts only: { supplierReference?, invoiceDate?, dueDate?, notes?, lines? }.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await updateBillDraft(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getInvoice, updateInvoiceDraft } from "../../../../../src/server/modules/receivables/invoice-service";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getInvoice(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await updateInvoiceDraft(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

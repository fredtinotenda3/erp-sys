import { NextRequest, NextResponse } from "next/server";
import { getInvoiceableLines } from "../../../../../../src/server/modules/receivables/invoice-service";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";

// Per order line: ordered, dispatched, already invoiced, and billable now.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getInvoiceableLines(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

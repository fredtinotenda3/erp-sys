import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { applyCredit, listCreditApplications } from "../../../../src/server/modules/receivables/customer-credit-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listCreditApplications(session, { customerId: p.get("customerId") ?? undefined, invoiceId: p.get("invoiceId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { clientRequestId, sourceInvoiceId, targetInvoiceId, amount, appliedOn? }
// 201 for a new record, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await applyCredit(session, await req.json());
    return NextResponse.json({ data: result.application, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

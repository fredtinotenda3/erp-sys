import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { createRefundDraft, listRefunds } from "../../../../src/server/modules/receivables/customer-credit-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const num = (k: string) => (p.get(k) ? Number(p.get(k)) : undefined);
    return NextResponse.json({ data: await listRefunds(session, { customerId: p.get("customerId") ?? undefined, status: p.get("status") ?? undefined, limit: num("limit"), offset: num("offset") }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { clientRequestId, paymentId | invoiceId, amount, method, reference?, notes? } -- creates a DRAFT.
// 201 for a new record, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createRefundDraft(session, await req.json());
    return NextResponse.json({ data: result.refund, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { proposePaymentRun } from "../../../../../../src/server/modules/payables/payment-run-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await proposePaymentRun(session, { branchId: p.get("branchId") ?? undefined, currency: p.get("currency") ?? undefined, dueBy: p.get("dueBy") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

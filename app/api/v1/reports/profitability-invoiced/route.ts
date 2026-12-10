import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getInvoicedProfitability } from "../../../../../src/server/modules/costing/invoiced-profitability";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getInvoicedProfitability(session, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined, branchId: p.get("branchId") ?? undefined, customerId: p.get("customerId") ?? undefined, productItemId: p.get("productItemId") ?? undefined, groupBy: p.get("groupBy") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

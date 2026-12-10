import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getIncomeStatement } from "../../../../../src/server/modules/ledger/ledger-reports";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getIncomeStatement(session, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined, branchId: p.get("branchId") ?? undefined, costCentreId: p.get("costCentreId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

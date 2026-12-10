import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getTrialBalance } from "../../../../../src/server/modules/ledger/ledger-reports";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getTrialBalance(session, { asOf: p.get("asOf") ?? undefined, branchId: p.get("branchId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

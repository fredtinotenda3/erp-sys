import { NextRequest, NextResponse } from "next/server";
import { getArAging } from "../../../../../src/server/modules/receivables/ar-service";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const data = await getArAging(session, {
      asOf: p.get("asOf") ?? undefined,
      branchId: p.get("branchId") ?? undefined,
      customerId: p.get("customerId") ?? undefined,
    });
    return NextResponse.json({ data });
  } catch (err) {
    return errorResponse(err);
  }
}

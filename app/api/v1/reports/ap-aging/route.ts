import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getApAging } from "../../../../../src/server/modules/payables/ap-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getApAging(session, { asOf: p.get("asOf") ?? undefined, branchId: p.get("branchId") ?? undefined, supplierId: p.get("supplierId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

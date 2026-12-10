import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getOee } from "../../../../../src/server/modules/scheduling/oee-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getOee(session, { branchId: p.get("branchId") ?? undefined, from: p.get("from") ?? undefined, to: p.get("to") ?? undefined, machineId: p.get("machineId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

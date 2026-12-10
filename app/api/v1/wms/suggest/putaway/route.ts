import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { suggestPutaway } from "../../../../../../src/server/modules/inventory/bin-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await suggestPutaway(session, { warehouseId: p.get("warehouseId") ?? undefined, itemId: p.get("itemId") ?? undefined, lotId: p.get("lotId") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

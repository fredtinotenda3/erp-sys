import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { suggestPick } from "../../../../../../src/server/modules/inventory/bin-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await suggestPick(session, { warehouseId: p.get("warehouseId") ?? undefined, itemId: p.get("itemId") ?? undefined, quantity: p.get("quantity") ? Number(p.get("quantity")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getAvailability } from "../../../../../src/server/modules/inventory/reservation-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getAvailability(session, {
      itemId: p.get("itemId") ?? undefined,
      warehouseId: p.get("warehouseId") ?? undefined,
    }) });
  } catch (err) {
    return errorResponse(err);
  }
}

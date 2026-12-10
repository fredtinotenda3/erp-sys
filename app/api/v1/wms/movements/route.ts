import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { listBinMovements, recordBinMovement } from "../../../../../src/server/modules/inventory/bin-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listBinMovements(session, { warehouseId: p.get("warehouseId") ?? undefined, itemId: p.get("itemId") ?? undefined, locationId: p.get("locationId") ?? undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await recordBinMovement(session, await req.json());
    return NextResponse.json({ data: result.movement, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { createStocktake, listStocktakes } from "../../../../src/server/modules/inventory/stocktake-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const num = (k: string) => (p.get(k) ? Number(p.get(k)) : undefined);
    return NextResponse.json({ data: await listStocktakes(session, {
      status: p.get("status") ?? undefined,
      warehouseId: p.get("warehouseId") ?? undefined,
      limit: num("limit"),
      offset: num("offset"),
    }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// 201 for a new record, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createStocktake(session, await req.json());
    return NextResponse.json({ data: result.stocktake, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

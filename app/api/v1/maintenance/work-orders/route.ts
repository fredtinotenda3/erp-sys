import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createCorrectiveWorkOrder, listWorkOrders } from "../../../../../src/server/modules/maintenance/maintenance-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listWorkOrders(session, { status: p.get("status") ?? undefined, machineId: p.get("machineId") ?? undefined, open: p.get("open") === "true" ? true : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createCorrectiveWorkOrder(session, await req.json());
    return NextResponse.json({ data: result.workOrder, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

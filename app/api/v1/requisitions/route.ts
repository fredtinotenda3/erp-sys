import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { createRequisition, listRequisitions } from "../../../../src/server/modules/purchasing/requisition-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listRequisitions(session, { status: p.get("status") ?? undefined, mine: p.get("mine") === "true" ? true : undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined, offset: p.get("offset") ? Number(p.get("offset")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createRequisition(session, await req.json());
    return NextResponse.json({ data: result.requisition, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createNonconformance, listNonconformances } from "../../../../../src/server/modules/quality-management/qms-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listNonconformances(session, { status: p.get("status") ?? undefined, source: p.get("source") ?? undefined, supplierId: p.get("supplierId") ?? undefined, open: p.get("open") === "true" ? true : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createNonconformance(session, await req.json());
    return NextResponse.json({ data: result.nonconformance, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

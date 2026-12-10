import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { listIqcQueue, recordReceiptInspection } from "../../../../../src/server/modules/quality-management/qms-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listIqcQueue(session, { days: p.get("days") ? Number(p.get("days")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await recordReceiptInspection(session, await req.json());
    return NextResponse.json({ data: result.inspection, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getSpcChart } from "../../../../../../src/server/modules/quality-management/qms-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getSpcChart(session, id, { limit: p.get("limit") ? Number(p.get("limit")) : undefined, from: p.get("from") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

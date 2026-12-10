import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getSupplierScorecard } from "../../../../../../src/server/modules/suppliers/supplier-performance-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getSupplierScorecard(session, id, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { getBudgetVsActual } from "../../../../../../src/server/modules/planning-finance/budget-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getBudgetVsActual(session, id, { throughMonth: p.get("throughMonth") ? Number(p.get("throughMonth")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

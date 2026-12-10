import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { getCashbook } from "../../../../../../../src/server/modules/bank/bank-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getCashbook(session, id, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

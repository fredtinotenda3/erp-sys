import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { closeYear, previewYearEnd } from "../../../../../src/server/modules/ledger/period-close-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await previewYearEnd(session, { fiscalYear: p.get("fiscalYear") ? Number(p.get("fiscalYear")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await closeYear(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

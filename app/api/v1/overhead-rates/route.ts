import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { createOverheadRate, listOverheadRates } from "../../../../src/server/modules/costing/overhead-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listOverheadRates(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Append-only: a new dated rate supersedes the previous one from its effective date.
// Body: { branchId?, basis, rate?, currency?, effectiveFrom: "YYYY-MM-DD", notes? }
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createOverheadRate(session, await req.json()) }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

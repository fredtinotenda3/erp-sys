import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { postStocktake } from "../../../../../../src/server/modules/inventory/stocktake-service";

// Posts every variance as an adjustment, atomically. 409 APPROVAL_REQUIRED if policy applies.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await postStocktake(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

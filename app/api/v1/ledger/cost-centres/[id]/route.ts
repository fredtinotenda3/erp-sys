import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { updateCostCentre } from "../../../../../../src/server/modules/ledger/cost-centre-service";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await updateCostCentre(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

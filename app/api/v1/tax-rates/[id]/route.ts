import { NextRequest, NextResponse } from "next/server";
import { updateTaxRate } from "../../../../../src/server/modules/tax/tax-rate-service";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";

// name, isDefault, isActive only -- a rate's code and percentage never change (DB-enforced).
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await updateTaxRate(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

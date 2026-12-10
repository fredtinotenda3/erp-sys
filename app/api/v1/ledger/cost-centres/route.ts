import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createCostCentre, listCostCentres } from "../../../../../src/server/modules/ledger/cost-centre-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listCostCentres(session, { includeInactive: p.get("includeInactive") === "true" ? true : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createCostCentre(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

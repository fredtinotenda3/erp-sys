import { NextRequest, NextResponse } from "next/server";
import { createTaxRate, listTaxRates } from "../../../../src/server/modules/tax/tax-rate-service";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const activeOnly = req.nextUrl.searchParams.get("activeOnly") === "true";
    return NextResponse.json({ data: await listTaxRates(session, { activeOnly }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createTaxRate(session, await req.json()) }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

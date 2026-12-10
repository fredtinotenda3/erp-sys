import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { getCashForecast } from "../../../../src/server/modules/planning-finance/cash-flow-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await getCashForecast(session, { weeks: p.get("weeks") ? Number(p.get("weeks")) : undefined, currency: p.get("currency") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

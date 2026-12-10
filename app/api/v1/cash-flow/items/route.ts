import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createForecastItem, listForecastItems } from "../../../../../src/server/modules/planning-finance/cash-flow-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listForecastItems(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createForecastItem(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

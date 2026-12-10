import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { runDepreciation } from "../../../../../src/server/modules/assets/fixed-asset-service";

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await runDepreciation(session, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { listMrpConversions } from "../../../../../src/server/modules/planning/mrp-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listMrpConversions(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

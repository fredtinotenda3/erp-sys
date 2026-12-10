import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { generateDueWorkOrders } from "../../../../../../src/server/modules/maintenance/maintenance-service";

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await generateDueWorkOrders(session, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

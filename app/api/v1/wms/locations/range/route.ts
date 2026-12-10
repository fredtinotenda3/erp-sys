import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { createLocationRange } from "../../../../../../src/server/modules/inventory/bin-service";

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createLocationRange(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

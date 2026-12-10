import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { listSpcCharacteristics } from "../../../../../src/server/modules/quality-management/qms-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listSpcCharacteristics(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

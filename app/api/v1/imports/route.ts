import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { listImports } from "../../../../src/server/modules/import/import-service";

// The organization's recent committed imports.
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await listImports(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

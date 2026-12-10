import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { commitImport } from "../../../../../src/server/modules/import/import-service";

// Body: { clientRequestId, csv, fileName? }. Imports every row or none (400 lists every problem).
// 201 for a new import, 200 + replayed for a retry of the same clientRequestId.
export async function POST(req: NextRequest, { params }: { params: Promise<{ kind: string }> }) {
  try {
    const session = await requireSession(req);
    const { kind } = await params;
    const result = await commitImport(session, kind, await req.json());
    return NextResponse.json({ data: result.import, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

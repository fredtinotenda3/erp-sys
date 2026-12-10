import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { countUnpostedDocuments, postMissingJournals } from "../../../../../src/server/modules/ledger/ledger-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await countUnpostedDocuments(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

// { limit? } -- posts entries for documents committed before the ledger existed. Idempotent.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await postMissingJournals(session, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

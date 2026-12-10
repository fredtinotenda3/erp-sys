import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { issueDebitNote } from "../../../../../../../src/server/modules/payables/debit-note-service";

// { issueDate? } -- assigns DN-.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await issueDebitNote(session, id, await req.json().catch(() => ({}))) });
  } catch (err) {
    return errorResponse(err);
  }
}

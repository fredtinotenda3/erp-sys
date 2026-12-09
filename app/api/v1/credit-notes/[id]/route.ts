import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { getCreditNote, updateCreditNoteDraft } from "../../../../../src/server/modules/receivables/credit-note-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getCreditNote(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Drafts only: reason and/or lines.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await updateCreditNoteDraft(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

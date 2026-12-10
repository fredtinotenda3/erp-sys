import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createManualJournal, listJournals } from "../../../../../src/server/modules/ledger/ledger-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listJournals(session, { from: p.get("from") ?? undefined, to: p.get("to") ?? undefined, sourceType: p.get("sourceType") ?? undefined, accountId: p.get("accountId") ?? undefined, currency: p.get("currency") ?? undefined, search: p.get("search") ?? undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined, offset: p.get("offset") ? Number(p.get("offset")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Manual journal: { clientRequestId, entryDate, currency, branchId?, memo, lines: [{ accountId, debit? | credit?, memo? }] }.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createManualJournal(session, await req.json());
    return NextResponse.json({ data: result.journal, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

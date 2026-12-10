import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createDebitNoteDraft, listDebitNotes } from "../../../../../src/server/modules/payables/debit-note-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listDebitNotes(session, { status: p.get("status") ?? undefined, supplierId: p.get("supplierId") ?? undefined, supplierInvoiceId: p.get("supplierInvoiceId") ?? undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined, offset: p.get("offset") ? Number(p.get("offset")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { clientRequestId, supplierInvoiceId, reason, supplierReference?, lines: [{ supplierInvoiceLineId, quantity, unitPrice? }] }.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createDebitNoteDraft(session, await req.json());
    return NextResponse.json({ data: result.debitNote, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

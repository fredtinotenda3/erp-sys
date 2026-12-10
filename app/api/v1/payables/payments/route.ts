import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createSupplierPaymentDraft, listSupplierPayments } from "../../../../../src/server/modules/payables/supplier-payment-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listSupplierPayments(session, { status: p.get("status") ?? undefined, supplierId: p.get("supplierId") ?? undefined, unallocated: p.get("unallocated") === "true" ? true : undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined, offset: p.get("offset") ? Number(p.get("offset")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { clientRequestId, supplierId, branchId, currency, amount, method, reference?, notes? } -- a DRAFT payment.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createSupplierPaymentDraft(session, await req.json());
    return NextResponse.json({ data: result.payment, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

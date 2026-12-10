import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createBillDraft, listBills } from "../../../../../src/server/modules/payables/supplier-invoice-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listBills(session, { status: p.get("status") ?? undefined, supplierId: p.get("supplierId") ?? undefined, purchaseOrderId: p.get("purchaseOrderId") ?? undefined, branchId: p.get("branchId") ?? undefined, currency: p.get("currency") ?? undefined, open: p.get("open") === "true" ? true : undefined, overdue: p.get("overdue") === "true" ? true : undefined, search: p.get("search") ?? undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined, offset: p.get("offset") ? Number(p.get("offset")) : undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { clientRequestId, purchaseOrderId? | (supplierId, branchId, currency), supplierReference, invoiceDate?, dueDate?, pricesIncludeTax?, notes?, lines } -- a DRAFT bill. 201 new, 200 + replayed for a retry.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createBillDraft(session, await req.json());
    return NextResponse.json({ data: result.bill, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

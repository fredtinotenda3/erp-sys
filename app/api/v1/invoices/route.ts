import { NextRequest, NextResponse } from "next/server";
import { createInvoiceDraft, listInvoices, type InvoiceStatus } from "../../../../src/server/modules/receivables/invoice-service";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const num = (k: string) => (p.get(k) ? Number(p.get(k)) : undefined);
    const flag = (k: string) => (p.get(k) === "true" ? true : undefined);
    const data = await listInvoices(session, {
      status: (p.get("status") as InvoiceStatus | null) ?? undefined,
      customerId: p.get("customerId") ?? undefined,
      salesOrderId: p.get("salesOrderId") ?? undefined,
      branchId: p.get("branchId") ?? undefined,
      currency: p.get("currency") ?? undefined,
      open: flag("open"),
      overdue: flag("overdue"),
      search: p.get("search") ?? undefined,
      limit: num("limit"),
      offset: num("offset"),
    });
    return NextResponse.json({ data });
  } catch (err) {
    return errorResponse(err);
  }
}

// 201 for a new draft, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await createInvoiceDraft(session, await req.json());
    return NextResponse.json({ data: result.invoice, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { listPayments, recordPayment, type PaymentStatus } from "../../../../src/server/modules/receivables/payment-service";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const num = (k: string) => (p.get(k) ? Number(p.get(k)) : undefined);
    const data = await listPayments(session, {
      status: (p.get("status") as PaymentStatus | null) ?? undefined,
      customerId: p.get("customerId") ?? undefined,
      branchId: p.get("branchId") ?? undefined,
      unallocated: p.get("unallocated") === "true" ? true : undefined,
      search: p.get("search") ?? undefined,
      limit: num("limit"),
      offset: num("offset"),
    });
    return NextResponse.json({ data });
  } catch (err) {
    return errorResponse(err);
  }
}

// 201 for a new receipt, 200 with replayed:true for a retry of the same clientRequestId.
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await recordPayment(session, await req.json());
    return NextResponse.json({ data: result.payment, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

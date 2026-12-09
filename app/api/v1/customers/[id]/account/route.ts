import { NextRequest, NextResponse } from "next/server";
import { getCustomerAccount } from "../../../../../../src/server/modules/receivables/ar-service";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";

// Open invoices and unapplied payments for one customer, per currency.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await getCustomerAccount(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

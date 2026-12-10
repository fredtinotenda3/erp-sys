import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { reverseCreditApplication } from "../../../../../../src/server/modules/receivables/customer-credit-service";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await reverseCreditApplication(session, id, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { startCounting } from "../../../../../../src/server/modules/inventory/stocktake-service";

// Snapshots expected quantities and opens counting.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await startCounting(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

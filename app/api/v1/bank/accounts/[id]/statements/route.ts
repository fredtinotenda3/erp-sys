import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../../src/server/shared/http";
import { importStatement, listStatements } from "../../../../../../../src/server/modules/bank/bank-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    return NextResponse.json({ data: await listStatements(session, id) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Imports a statement CSV: 201 new, 200 replayed.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const result = await importStatement(session, id, await req.json());
    return NextResponse.json({ data: result.statement, replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

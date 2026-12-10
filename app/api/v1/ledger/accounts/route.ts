import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createAccount, listAccounts } from "../../../../../src/server/modules/ledger/ledger-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listAccounts(session, { includeInactive: p.get("includeInactive") === "true" ? true : undefined, type: p.get("type") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

// { code, name, type, description? }
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createAccount(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../src/server/shared/http";
import { createBankAccount, listBankAccounts } from "../../../../../src/server/modules/bank/bank-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listBankAccounts(session, { includeInactive: p.get("includeInactive") === "true" ? true : undefined, currency: p.get("currency") ?? undefined }) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await createBankAccount(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

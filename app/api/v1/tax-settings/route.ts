import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { getTaxSettings, setTaxSettings } from "../../../../src/server/modules/tax/tax-rate-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await getTaxSettings(session) });
  } catch (err) {
    return errorResponse(err);
  }
}

// Body: { pricesIncludeTaxDefault: boolean } -- the default for NEW invoices only.
export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession(req);
    return NextResponse.json({ data: await setTaxSettings(session, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

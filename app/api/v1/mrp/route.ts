import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { mrpToCsv, runMrp } from "../../../../src/server/modules/planning/mrp-service";

// ?branchId=&onlySuggestions=true&format=csv -- computed on request; nothing is stored or created.
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const result = await runMrp(session, {
      ...(p.get("branchId") ? { branchId: p.get("branchId")! } : {}),
      ...(p.get("onlySuggestions") === "true" ? { onlySuggestions: true } : {}),
    });
    if (p.get("format") === "csv") {
      return new NextResponse(mrpToCsv(result), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="mrp-${new Date().toISOString().slice(0, 10)}.csv"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }
    return NextResponse.json({ data: result });
  } catch (err) {
    return errorResponse(err);
  }
}

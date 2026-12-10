import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { assertCapability } from "../../../../../../src/server/shared/authz";
import { importTemplate } from "../../../../../../src/server/modules/import/import-service";

// A header-only CSV with the columns this import expects (download, fill in, upload).
export async function GET(req: NextRequest, { params }: { params: Promise<{ kind: string }> }) {
  try {
    const session = await requireSession(req);
    assertCapability(session.role, "data:import");
    const { kind } = await params;
    const t = importTemplate(kind);
    return new NextResponse(t.csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="operis-${t.kind}-template.csv"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { previewImport } from "../../../../../../src/server/modules/import/import-service";

// Body: { csv, fileName? }. Validates without importing: row count, every error, the first rows as read.
export async function POST(req: NextRequest, { params }: { params: Promise<{ kind: string }> }) {
  try {
    const session = await requireSession(req);
    const { kind } = await params;
    return NextResponse.json({ data: await previewImport(session, kind, await req.json()) });
  } catch (err) {
    return errorResponse(err);
  }
}

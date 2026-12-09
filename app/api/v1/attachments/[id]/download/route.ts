import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { contentDisposition, downloadAttachment } from "../../../../../../src/server/modules/attachments/attachment-service";

// Always a download, never rendered inline: attachment disposition, nosniff, and a sandbox CSP
// so even a browser that ignores the disposition can't run anything in the file.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(req);
    const { id } = await params;
    const { meta, bytes } = await downloadAttachment(session, id);
    return new NextResponse(Buffer.from(bytes), {
      status: 200,
      headers: {
        "Content-Type": meta.contentType,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": contentDisposition(meta.fileName),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

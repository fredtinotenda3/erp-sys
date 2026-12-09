import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../src/server/shared/http";
import { ValidationError } from "../../../../src/server/shared/errors";
import { listAttachments, MAX_ATTACHMENT_BYTES, uploadAttachment } from "../../../../src/server/modules/attachments/attachment-service";

// ?entityType=&entityId= -- files on one record, visible to whoever can see the record.
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    return NextResponse.json({ data: await listAttachments(session, p.get("entityType") ?? "", p.get("entityId") ?? "") });
  } catch (err) {
    return errorResponse(err);
  }
}

// multipart/form-data: entityType, entityId, file, description?
// The body is bounded BEFORE it is read (Content-Length required), so an oversized upload is
// refused without being buffered. Type and size are re-checked on the actual bytes by the service.
const MULTIPART_OVERHEAD = 64 * 1024;
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const length = Number(req.headers.get("content-length"));
    if (!Number.isFinite(length) || length <= 0) {
      return NextResponse.json({ error: { code: "LENGTH_REQUIRED", message: "Content-Length is required" } }, { status: 411 });
    }
    if (length > MAX_ATTACHMENT_BYTES + MULTIPART_OVERHEAD) {
      return NextResponse.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Files can be at most 10 MB" } }, { status: 413 });
    }
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) throw new ValidationError("Send the file as multipart/form-data");
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new ValidationError("Choose a file to upload");
    const text = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : "");
    const data = await uploadAttachment(session, {
      entityType: text("entityType"),
      entityId: text("entityId"),
      fileName: file.name,
      bytes: new Uint8Array(await file.arrayBuffer()),
      description: text("description") || null,
    });
    return NextResponse.json({ data }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

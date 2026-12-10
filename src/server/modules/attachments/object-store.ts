// S3-compatible object storage for attachment bytes (AWS S3, MinIO, Cloudflare R2, Wasabi, ...).
//
// Configured entirely from server env; when ATTACHMENT_STORAGE is not "s3" new uploads keep using
// the database (attachment_blob). Objects are written with the attachment's content type and its
// SHA-256 (x-amz-meta-sha256) so a copy can be verified; optional server-side encryption.
//   ATTACHMENT_STORAGE=s3
//   S3_BUCKET, S3_REGION (default us-east-1), S3_ENDPOINT (for non-AWS), S3_FORCE_PATH_STYLE=true (MinIO),
//   S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY (else the SDK's default credential chain),
//   S3_KEY_PREFIX (default "attachments/"), S3_SSE (AES256 | aws:kms)
// The bucket should be private (no public ACL/policy): files are only ever served through the app,
// after its authorization checks.

export interface ObjectStore {
  /** Human-readable target, for logs and the migration report (no credentials). */
  readonly describe: string;
  put(key: string, bytes: Uint8Array, meta: { contentType: string; sha256: string }): Promise<void>;
  /** null when the object does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

let store: ObjectStore | null | undefined;

export async function s3ObjectStoreFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<ObjectStore | null> {
  if (env.ATTACHMENT_STORAGE !== "s3") return null;
  const bucket = env.S3_BUCKET;
  if (!bucket) throw new Error("ATTACHMENT_STORAGE=s3 needs S3_BUCKET");
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, NoSuchKey } = await import("@aws-sdk/client-s3");
  const client = new S3Client({
    region: env.S3_REGION || "us-east-1",
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
    ...(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? { credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } } : {}),
  });
  const sse = env.S3_SSE === "AES256" || env.S3_SSE === "aws:kms" ? env.S3_SSE : undefined;
  return {
    describe: `s3://${bucket}${env.S3_ENDPOINT ? ` at ${new URL(env.S3_ENDPOINT).host}` : ""}`,
    async put(key, bytes, meta) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket, Key: key, Body: bytes, ContentType: meta.contentType, ContentLength: bytes.byteLength,
          Metadata: { sha256: meta.sha256 }, ...(sse ? { ServerSideEncryption: sse } : {}),
        }),
      );
    },
    async get(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!r.Body) return null;
        return new Uint8Array(await r.Body.transformToByteArray());
      } catch (err) {
        if (err instanceof NoSuchKey || (err as { name?: string }).name === "NoSuchKey") return null;
        throw err;
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

/** The configured object store, or null (database storage). */
export async function currentObjectStore(): Promise<ObjectStore | null> {
  if (store === undefined) store = await s3ObjectStoreFromEnv();
  return store;
}

/** For tests and for deployments that wire storage themselves. */
export function setObjectStore(s: ObjectStore | null | undefined) {
  store = s;
}

export const objectKey = (orgId: string, attachmentId: string) => `${process.env.S3_KEY_PREFIX ?? "attachments/"}${orgId}/${attachmentId}`;

/** In-memory store with the same contract (tests, local development). */
export function memoryObjectStore(): ObjectStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    describe: "memory",
    objects,
    async put(key, bytes) {
      objects.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

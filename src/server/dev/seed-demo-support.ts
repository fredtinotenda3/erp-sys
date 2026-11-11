// Shared, side-effect-free helpers for the Mavuno demo seed (seed-demo.ts and
// seed-demo-extended.ts). Extracted from seed-demo.ts so the extension module
// can reuse them without a circular import. No database access happens here.
import { createHash } from "node:crypto";

/** Deterministic, RFC-4122-shaped id so a re-run replays instead of duplicating. Own namespace, distinct from seed-dev.ts's seedUuid, so the two seeds' clientRequestIds never collide. */
export function demoUuid(key: string): string {
  const h = createHash("sha1").update(`operis-mavuno-demo-seed:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface SeedReport {
  created: Record<string, number>;
  existing: Record<string, number>;
  warnings: string[];
}
export const newReport = (): SeedReport => ({ created: {}, existing: {}, warnings: [] });
export const bump = (r: SeedReport, kind: string, wasCreated: boolean) => {
  const bucket = wasCreated ? r.created : r.existing;
  bucket[kind] = (bucket[kind] ?? 0) + 1;
};

/** Day offset from today, YYYY-MM-DD -- for date-only fields (requestedDeliveryDate, expiryDate). */
export const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
/** Day offset from today, full ISO timestamp -- for occurredAt-style fields (receivedAt, dispatchedAt, deliveredAt). */
export const at = (n: number) => new Date(Date.now() + n * 864e5).toISOString();

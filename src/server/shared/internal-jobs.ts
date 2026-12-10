// Internal job endpoints (email dispatch, attachment rescans/moves) are called by a scheduler, not
// by users: they carry no session and are authorized by one shared bearer secret,
// INTERNAL_JOB_SECRET (at least 32 characters). Without it configured the endpoints don't exist.
import { timingSafeEqual } from "node:crypto";

export const MIN_INTERNAL_SECRET_LENGTH = 32;

/** Constant-time check of "Authorization: Bearer <secret>". */
export function isInternalJobAuthorized(authorizationHeader: string | null, secret = process.env.INTERNAL_JOB_SECRET): boolean {
  if (!secret || secret.length < MIN_INTERNAL_SECRET_LENGTH || !authorizationHeader?.startsWith("Bearer ")) return false;
  const given = Buffer.from(authorizationHeader.slice("Bearer ".length));
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}

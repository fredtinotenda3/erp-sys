// Chart of accounts: the system accounts automatic posting needs, created on first use.
//
// An organization's chart starts with fourteen system accounts (one per system key). They are
// configuration, not data: codes and names can be changed and more accounts added at any time, but
// a system account keeps its key and type and can't be deactivated (DB guard). ensureDefaultChart is
// idempotent and serialised per organization, so concurrent first postings create each account once.
import type { Prisma } from "../../../generated/prisma/client";

export const SYSTEM_ACCOUNTS = [
  { key: "cash", code: "1000", name: "Cash on hand", type: "asset" },
  { key: "bank", code: "1010", name: "Bank", type: "asset" },
  { key: "accounts_receivable", code: "1100", name: "Accounts receivable", type: "asset" },
  { key: "tax_input", code: "1200", name: "Tax recoverable (input tax)", type: "asset" },
  { key: "accounts_payable", code: "2000", name: "Accounts payable", type: "liability" },
  { key: "tax_output", code: "2100", name: "Tax payable (output tax)", type: "liability" },
  { key: "opening_balance_equity", code: "3000", name: "Opening balance equity", type: "equity" },
  { key: "retained_earnings", code: "3100", name: "Retained earnings", type: "equity" },
  { key: "sales_revenue", code: "4000", name: "Sales revenue", type: "income" },
  { key: "purchases", code: "5000", name: "Purchases", type: "expense" },
  // Fixed assets (migration 20261213120000).
  { key: "fixed_assets", code: "1500", name: "Property, plant and equipment", type: "asset" },
  { key: "accumulated_depreciation", code: "1510", name: "Accumulated depreciation", type: "asset" },
  { key: "depreciation_expense", code: "6500", name: "Depreciation", type: "expense" },
  { key: "asset_disposal", code: "6510", name: "Loss (gain) on disposal of assets", type: "expense" },
] as const;

export type SystemKey = (typeof SYSTEM_ACCOUNTS)[number]["key"];
export const CONTROL_KEYS: readonly SystemKey[] = ["accounts_receivable", "accounts_payable"];

/** Creates any missing system accounts; returns system key -> account id. Runs inside the caller's transaction. */
export async function ensureDefaultChart(tx: Prisma.TransactionClient, orgId: string): Promise<Record<SystemKey, string>> {
  const existing = await tx.ledgerAccount.findMany({ where: { orgId, systemKey: { not: null } }, select: { id: true, systemKey: true } });
  if (existing.length < SYSTEM_ACCOUNTS.length) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gl_chart:" + orgId}))`;
    const again = await tx.ledgerAccount.findMany({ where: { orgId }, select: { systemKey: true, code: true } });
    const haveKeys = new Set(again.map((a) => a.systemKey).filter(Boolean));
    const usedCodes = new Set(again.map((a) => a.code));
    for (const s of SYSTEM_ACCOUNTS) {
      if (haveKeys.has(s.key)) continue;
      // A user may already have taken the default code: suffix it rather than fail the posting.
      let code: string = s.code;
      for (let n = 1; usedCodes.has(code); n++) code = `${s.code}-${n}`;
      usedCodes.add(code);
      await tx.ledgerAccount.create({ data: { orgId, code, name: s.name, type: s.type, systemKey: s.key } });
    }
    existing.splice(0, existing.length, ...(await tx.ledgerAccount.findMany({ where: { orgId, systemKey: { not: null } }, select: { id: true, systemKey: true } })));
  }
  return Object.fromEntries(existing.map((a) => [a.systemKey!, a.id])) as Record<SystemKey, string>;
}

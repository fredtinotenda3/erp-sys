import { NextRequest } from "next/server";
import { getArAging } from "../../../../../../src/server/modules/receivables/ar-service";
import { requireSession } from "../../../../../../src/server/modules/iam/session-guard";
import { errorResponse } from "../../../../../../src/server/shared/http";
import { csvResponse, toCsv } from "../../../../../../lib/csv";

// Same data and permissions as GET /api/v1/reports/ar-aging. One row per customer per currency;
// amounts are never combined across currencies, so the currency column is part of every row.
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const p = req.nextUrl.searchParams;
    const report = await getArAging(session, {
      asOf: p.get("asOf") ?? undefined,
      branchId: p.get("branchId") ?? undefined,
      customerId: p.get("customerId") ?? undefined,
    });
    const rows = report.rows.map((r) => [
      r.customer.name,
      r.currency,
      r.buckets.current,
      r.buckets.d1_30,
      r.buckets.d31_60,
      r.buckets.d61_90,
      r.buckets.d90_plus,
      r.outstanding,
      r.unapplied,
      r.netBalance,
      r.invoiceCount,
      r.oldestDueDate ?? "",
    ]);
    return csvResponse(
      `ar-aging-${report.asOf}.csv`,
      toCsv(["Customer", "Currency", "Not yet due", "1-30 days overdue", "31-60 days overdue", "61-90 days overdue", "Over 90 days overdue", "Outstanding", "Unapplied payments", "Net balance", "Open invoices", "Oldest due date"], rows),
    );
  } catch (err) {
    return errorResponse(err);
  }
}

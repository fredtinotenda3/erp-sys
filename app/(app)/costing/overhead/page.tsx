import { listOverheadRates } from "../../../../src/server/modules/costing/overhead-service";
import { NewOverheadRateForm } from "../../../../components/features/settings/tax-overhead-forms";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadCurrencies } from "../../../../lib/server/lookups";

export const metadata = { title: "Overhead rates · Operis" };
type Rate = Awaited<ReturnType<typeof listOverheadRates>>[number];
const BASIS: Record<string, string> = { none: "No overhead", percent_of_material: "% of material", percent_of_labour: "% of labour", per_labour_hour: "Per labour hour" };

export default async function OverheadPage() {
  const ctx = await getPageContext();
  if (!ctx.can("cost:read")) return <AccessDenied what="overhead rates" />;
  const [res, currencies] = await Promise.all([load<Rate[]>(() => listOverheadRates(ctx.session)), loadCurrencies()]);
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="overhead rates" />;
  return (
    <>
      <PageHeader
        title="Overhead rates"
        description="How factory overhead is added to job cost. When a job completes, the rate in force that day (its branch's own rate first, else the organization's) is applied and frozen with the job's cost; later rates never change finished jobs. Rates can't be edited — add a new one with a later date."
      />
      <div className="max-w-5xl space-y-4">
        {ctx.can("overhead:manage") ? <NewOverheadRateForm branches={ctx.me.branches.map((b) => ({ id: b.id, name: b.name }))} canOrgWide={ctx.session.role === "OWNER_ADMIN"} currencies={currencies.map((c) => c.code)} /> : null}
        {res.data.length === 0 ? (
          <EmptyState title="No overhead method yet">Until one is set, job cost shows overhead as unavailable — never as zero.</EmptyState>
        ) : (
          <Card>
            <Table>
              <THead><tr><TH>Effective from</TH><TH>Applies to</TH><TH>Method</TH><TH className="text-right">Rate</TH><TH>Notes</TH></tr></THead>
              <TBody>
                {res.data.map((r) => (
                  <TR key={r.id}>
                    <TD>{formatDate(r.effectiveFrom)}</TD>
                    <TD>{r.branchId ? ctx.branchName(r.branchId) : "Whole organization"}</TD>
                    <TD>{BASIS[r.basis] ?? r.basis}</TD>
                    <TD className="text-right">{r.rate === null ? "—" : r.basis === "per_labour_hour" ? `${r.rate} ${r.currency}/h` : `${r.rate}%`}</TD>
                    <TD className="text-muted-foreground">{r.notes ?? ""}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  );
}

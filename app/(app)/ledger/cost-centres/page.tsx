import { listCostCentres, type CostCentreView } from "../../../../src/server/modules/ledger/cost-centre-service";
import { CostCentreForm, CostCentreToggle } from "../../../../components/features/ledger/close-books-forms";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { ActiveBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Cost centres · Operis" };

export default async function CostCentresPage() {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read") && !ctx.can("cost_centre:manage")) return <AccessDenied what="cost centres" />;
  const res = await load<CostCentreView[]>(() => listCostCentres(ctx.session, { includeInactive: true }));
  const manage = ctx.can("cost_centre:manage");
  return (
    <>
      <PageHeader title="Cost centres" description="Departments or cost centres: tag bill lines, bank entries and journal lines with them, filter the income statement, and budget per department." />
      {manage ? <Card className="mb-4 p-4"><CostCentreForm /></Card> : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="cost centres" /> : res.data.length === 0 ? <EmptyState title="No cost centres yet" /> : (
        <Card><Table>
          <THead><tr><TH>Code</TH><TH>Name</TH><TH>Status</TH><TH /></tr></THead>
          <TBody>{res.data.map((c) => <TR key={c.id}><TD className="font-medium">{c.code}</TD><TD>{c.name}</TD><TD><ActiveBadge active={c.isActive} /></TD><TD>{manage ? <CostCentreToggle id={c.id} isActive={c.isActive} /> : null}</TD></TR>)}</TBody>
        </Table></Card>
      )}
    </>
  );
}

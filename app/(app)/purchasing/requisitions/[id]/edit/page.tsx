import { getRequisition, type RequisitionView } from "../../../../../../src/server/modules/purchasing/requisition-service";
import { RequisitionForm } from "../../../../../../components/features/purchasing/requisition-forms";
import { PageHeader } from "../../../../../../components/ui/page-header";
import { AccessDenied, ErrorState, LoadFailure } from "../../../../../../components/ui/states";
import { RECEIVABLE } from "../../../../../../lib/labels";
import { getPageContext, load } from "../../../../../../lib/server/page-context";
import { loadCurrencies, loadItems } from "../../../../../../lib/server/lookups";

export const metadata = { title: "Edit requisition · Operis" };

export default async function EditRequisitionPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("requisition:create")) return <AccessDenied what="editing requisitions" />;
  const { id } = await params;
  const res = await load<RequisitionView>(() => getRequisition(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this requisition" />;
  const r = res.data;
  if (r.status !== "draft" || r.requestedBy?.id !== ctx.session.userId) return <ErrorState message="Only the requester can edit, and only while it is a draft." />;
  const [items, currencies] = await Promise.all([loadItems(ctx, { isActive: true }), loadCurrencies()]);
  return (
    <>
      <PageHeader title={`Edit ${r.requisitionNumber}`} crumbs={[{ label: "Requisitions", href: "/purchasing/requisitions" }, { label: r.requisitionNumber, href: `/purchasing/requisitions/${r.id}` }, { label: "Edit" }]} />
      <RequisitionForm
        branches={ctx.me.branches}
        products={items.list.filter((i) => RECEIVABLE.includes(i.itemType)).map((i) => ({ id: i.id, sku: i.sku, name: i.name, uom: i.uom }))}
        currencies={currencies.map((c) => c.code)}
        defaultBranchId={r.branchId}
        requisition={{ id: r.id, purpose: r.purpose, neededBy: r.neededBy, lines: r.lines.map((l) => ({ itemId: l.item.id, quantity: l.quantity, neededBy: l.neededBy, estimatedUnitPrice: l.estimatedUnitPrice, notes: l.notes })) }}
      />
    </>
  );
}

import { RequisitionForm } from "../../../../../components/features/purchasing/requisition-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, ErrorState } from "../../../../../components/ui/states";
import { RECEIVABLE } from "../../../../../lib/labels";
import { getPageContext } from "../../../../../lib/server/page-context";
import { loadCurrencies, loadItems } from "../../../../../lib/server/lookups";

export const metadata = { title: "New requisition · Operis" };

export default async function NewRequisitionPage() {
  const ctx = await getPageContext();
  if (!ctx.can("requisition:create")) return <AccessDenied what="raising requisitions" />;
  if (!ctx.can("item:read")) return <AccessDenied what="the item list needed to raise a requisition" />;
  const [items, currencies] = await Promise.all([loadItems(ctx, { isActive: true }), loadCurrencies()]);
  if (!items.available) return <ErrorState message="The item list couldn't be loaded. Try again in a moment." />;
  return (
    <>
      <PageHeader title="New requisition" crumbs={[{ label: "Requisitions", href: "/purchasing/requisitions" }, { label: "New" }]} description="Saved as a draft. Submit it for approval when it's complete; someone other than you approves it." />
      <RequisitionForm branches={ctx.me.branches} products={items.list.filter((i) => RECEIVABLE.includes(i.itemType)).map((i) => ({ id: i.id, sku: i.sku, name: i.name, uom: i.uom }))} currencies={currencies.map((c) => c.code)} defaultBranchId={ctx.selectedBranchId} />
    </>
  );
}

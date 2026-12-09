import { NewStocktakeForm } from "../../../../../components/features/inventory/stocktake-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied } from "../../../../../components/ui/states";
import { getPageContext } from "../../../../../lib/server/page-context";
import { loadItems, loadWarehouses } from "../../../../../lib/server/lookups";

export const metadata = { title: "New stocktake · Operis" };

export default async function NewStocktakePage() {
  const ctx = await getPageContext();
  if (!ctx.can("stocktake:count")) return <AccessDenied what="creating stocktakes" />;
  const [warehouses, items] = await Promise.all([loadWarehouses(ctx), loadItems(ctx)]);
  return (
    <>
      <PageHeader title="New stocktake" crumbs={[{ label: "Stocktakes", href: "/inventory/stocktakes" }, { label: "New" }]} description="One open stocktake per warehouse at a time." />
      <NewStocktakeForm
        warehouses={warehouses.list.filter((w) => w.isActive).map((w) => ({ id: w.id, name: w.name }))}
        items={items.list.map((i) => ({ id: i.id, sku: i.sku, name: i.name }))}
      />
    </>
  );
}

import { listLocations, type LocationRow } from "../../../../../src/server/modules/inventory/bin-service";
import { PrintButton } from "../../../../../components/features/shared/print-button";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { code128Svg } from "../../../../../lib/barcode/code128";
import { humanize } from "../../../../../lib/format";
import { loadWarehouses } from "../../../../../lib/server/lookups";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";

export const metadata = { title: "Location labels · Operis" };

export default async function LabelsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("wms:read")) return <AccessDenied what="location labels" />;
  const warehouses = await loadWarehouses(ctx);
  const wanted = param((await searchParams).warehouse);
  const warehouseId = wanted && warehouses.byId.has(wanted) ? wanted : warehouses.list[0]?.id;
  if (!warehouseId) return <EmptyState title="No warehouse yet" />;
  const res = await load<LocationRow[]>(() => listLocations(ctx.session, warehouseId));
  return (
    <>
      <div className="print:hidden"><PageHeader title={`Location labels · ${warehouses.byId.get(warehouseId)?.name ?? ""}`} crumbs={[{ label: "Bins", href: `/inventory/bins?warehouse=${warehouseId}` }]} description="Code 128 barcodes of every active location, readable by any keyboard-wedge scanner. Print and stick on the racking." actions={<PrintButton />} /></div>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="locations" /> : res.data.length === 0 ? <EmptyState title="No locations yet" /> : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 print:grid-cols-3">
          {res.data.map((l) => (
            <div key={l.id} className="break-inside-avoid rounded border border-border bg-white p-3 text-center text-black">
              {/* SVG built by our own encoder; the text inside is escaped there. */}
              <div className="mx-auto [&>svg]:h-auto [&>svg]:max-w-full" dangerouslySetInnerHTML={{ __html: code128Svg(l.code, { moduleWidth: 2, height: 56 }) }} />
              <div className="mt-1 text-xs">{humanize(l.kind)}{l.name ? ` · ${l.name}` : ""}</div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

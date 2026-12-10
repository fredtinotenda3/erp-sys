import Link from "next/link";
import { Plus, Printer, ScanLine } from "lucide-react";

import { getBinReconciliation, getBinStock, listBinMovements, listLocations, suggestPick, type BinReconciliationRow, type BinStockRow, type LocationRow } from "../../../../src/server/modules/inventory/bin-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { LocalTime } from "../../../../components/ui/local-time";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { ActiveBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, formatQuantity, humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { loadItems, loadWarehouses } from "../../../../lib/server/lookups";
import { getPageContext, load, param, UUID_RE } from "../../../../lib/server/page-context";

export const metadata = { title: "Warehouse bins · Operis" };
const KINDS = ["receiving", "storage", "picking", "shipping", "quarantine"].map((k) => ({ value: k, label: humanize(k) }));

export default async function BinsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("wms:read")) return <AccessDenied what="warehouse bins" />;
  const sp = await searchParams;
  const warehouses = await loadWarehouses(ctx);
  const wanted = param(sp.warehouse);
  const warehouseId = wanted && warehouses.byId.has(wanted) ? wanted : warehouses.list[0]?.id;
  if (!warehouseId) return <EmptyState title="No warehouse yet" />;
  const pickItem = param(sp.pickItem);
  const pickQty = Number(param(sp.pickQty));
  const [locs, rec, stock, moves, items, pick] = await Promise.all([
    load<LocationRow[]>(() => listLocations(ctx.session, warehouseId, { includeInactive: true })),
    load<Jsonify<BinReconciliationRow>[]>(() => getBinReconciliation(ctx.session, warehouseId)),
    load<Jsonify<BinStockRow>[]>(() => getBinStock(ctx.session, { warehouseId })),
    load<Jsonify<Awaited<ReturnType<typeof listBinMovements>>>>(() => listBinMovements(ctx.session, { warehouseId, limit: 25 })),
    loadItems(ctx, { isActive: true }),
    pickItem && UUID_RE.test(pickItem) && pickQty > 0 ? load<Jsonify<Awaited<ReturnType<typeof suggestPick>>>>(() => suggestPick(ctx.session, { warehouseId, itemId: pickItem, quantity: pickQty })) : null,
  ]);
  const manage = ctx.can("wms:manage");
  const discrepancies = rec.ok ? rec.data.filter((r) => r.discrepancy) : [];
  return (
    <>
      <PageHeader title="Warehouse bins" description="Where stock sits inside a warehouse. Stock totals always come from the stock ledger; bins are a sub-ledger of putaway, moves and picks between locations. Unbinned stock is on hand but not yet put away."
        actions={<div className="flex gap-2">
          {ctx.can("wms:move") ? <Link href="/inventory/scan" className={buttonVariants()}><ScanLine /> Scanner</Link> : null}
          <Link href={`/inventory/bins/labels?warehouse=${warehouseId}`} className={buttonVariants({ variant: "outline" })}><Printer /> Location labels</Link>
        </div>} />
      <FilterBar resetHref="/inventory/bins">
        <FilterField id="f-wh" label="Warehouse"><Select id="f-wh" name="warehouse" defaultValue={warehouseId}>{warehouses.list.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</Select></FilterField>
      </FilterBar>
      {discrepancies.length > 0 ? <Notice tone="warning" className="mb-4" title="Bins hold more than the stock ledger">{discrepancies.map((d) => `${d.item.sku}: ${d.discrepancy} ${d.item.uom}`).join(" · ")}. Stock left through another flow without a pick — record an “unbin” from the right location once you’ve found it.</Notice> : null}

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Locations</h2>
          {!locs.ok ? <LoadFailure status={locs.status} message={locs.message} what="locations" /> : locs.data.length === 0 ? <p className="mb-3 text-sm text-muted-foreground">No locations yet.</p> : (
            <Table>
              <THead><tr><TH>Code</TH><TH>Kind</TH><TH className="text-right">Items</TH><TH>Status</TH><TH /></tr></THead>
              <TBody>{locs.data.map((l) => (
                <TR key={l.id}>
                  <TD className="font-mono font-medium">{l.code}{l.name ? <span className="ml-2 font-sans font-normal text-muted-foreground">{l.name}</span> : null}</TD>
                  <TD>{humanize(l.kind)}</TD><TD className="text-right tabular-nums">{l.items}</TD><TD><ActiveBadge active={l.isActive} /></TD>
                  <TD>{manage ? <ApiForm path={`/api/v1/wms/locations/${l.id}`} method="PATCH" extraBody={{ isActive: !l.isActive }} submitLabel={l.isActive ? "Deactivate" : "Activate"} /> : null}</TD>
                </TR>
              ))}</TBody>
            </Table>
          )}
          {manage ? (
            <div className="mt-4 space-y-4 border-t border-border pt-4">
              <ApiForm path="/api/v1/wms/locations" extraBody={{ warehouseId }} inline submitLabel={<><Plus /> Add</>}
                fields={[{ name: "code", label: "Code", required: true, placeholder: "A-01-02" }, { name: "kind", label: "Kind", type: "select", required: true, defaultValue: "storage", options: KINDS }, { name: "name", label: "Name" }]} />
              <ApiForm path="/api/v1/wms/locations/range" extraBody={{ warehouseId }} inline submitLabel={<><Plus /> Add a run</>}
                fields={[{ name: "prefix", label: "Prefix", required: true, placeholder: "A-" }, { name: "from", label: "From", type: "number", required: true, defaultValue: 1, className: "w-20" }, { name: "to", label: "To", type: "number", required: true, defaultValue: 20, className: "w-20" }, { name: "digits", label: "Digits", type: "number", defaultValue: 2, className: "w-20" }, { name: "kind", label: "Kind", type: "select", required: true, defaultValue: "storage", options: KINDS }]} />
            </div>
          ) : null}
        </Card>

        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Bins vs stock ledger</h2>
          {!rec.ok ? <LoadFailure status={rec.status} message={rec.message} what="the reconciliation" /> : rec.data.length === 0 ? <p className="text-sm text-muted-foreground">No stock in this warehouse.</p> : (
            <Table>
              <THead><tr><TH>Item</TH><TH className="text-right">On hand</TH><TH className="text-right">In bins</TH><TH className="text-right">Unbinned</TH></tr></THead>
              <TBody>{rec.data.map((r) => (
                <TR key={r.item.id}>
                  <TD>{r.item.sku} <span className="text-muted-foreground">{r.item.name}</span></TD>
                  <TD className="text-right tabular-nums">{formatQuantity(r.onHand, r.item.uom)}</TD><TD className="text-right tabular-nums">{formatQuantity(r.binned)}</TD>
                  <TD className={`text-right tabular-nums ${r.discrepancy ? "font-medium text-destructive" : ""}`}>{r.discrepancy ? `−${r.discrepancy} (over-binned)` : formatQuantity(r.unbinned)}</TD>
                </TR>
              ))}</TBody>
            </Table>
          )}
        </Card>
      </div>

      <Card className="mt-4 p-4">
        <h2 className="mb-3 text-sm font-semibold">Pick list (first expiry first out)</h2>
        <form method="get" className="mb-3 flex flex-wrap items-end gap-3">
          <input type="hidden" name="warehouse" value={warehouseId} />
          <FilterField id="f-pick-item" label="Item" className="min-w-72"><Select id="f-pick-item" name="pickItem" defaultValue={pickItem ?? ""}><option value="">Choose…</option>{items.list.map((i) => <option key={i.id} value={i.id}>{i.sku} · {i.name}</option>)}</Select></FilterField>
          <FilterField id="f-pick-qty" label="Quantity"><Input id="f-pick-qty" name="pickQty" inputMode="decimal" defaultValue={Number.isFinite(pickQty) && pickQty > 0 ? String(pickQty) : ""} className="w-28" /></FilterField>
          <button type="submit" className={buttonVariants({ variant: "secondary" })}>Suggest</button>
        </form>
        {pick ? (!pick.ok ? <LoadFailure status={pick.status} message={pick.message} what="the pick list" /> : (
          <>
            {pick.data.shortfall ? <Notice tone="warning" className="mb-2">Short by {pick.data.shortfall}: not enough usable stock in pickable bins (unbinned stock, quarantine and expired or held lots aren’t offered).</Notice> : null}
            <Table>
              <THead><tr><TH>#</TH><TH>Location</TH><TH>Lot</TH><TH>Expires</TH><TH className="text-right">Pick</TH></tr></THead>
              <TBody>{pick.data.lines.map((l, n) => <TR key={n}><TD>{n + 1}</TD><TD className="font-mono">{l.location.code}</TD><TD>{l.lot?.lotNumber ?? "—"}</TD><TD>{formatDate(l.lot?.expiryDate ?? null)}</TD><TD className="text-right tabular-nums">{formatQuantity(l.quantity, l.item.uom)}</TD></TR>)}</TBody>
            </Table>
          </>
        )) : null}
      </Card>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">What’s in each bin</h2>
          {!stock.ok ? <LoadFailure status={stock.status} message={stock.message} what="bin stock" /> : stock.data.length === 0 ? <p className="text-sm text-muted-foreground">Nothing put away yet.</p> : (
            <Table>
              <THead><tr><TH>Location</TH><TH>Item</TH><TH>Lot</TH><TH className="text-right">Quantity</TH></tr></THead>
              <TBody>{stock.data.map((s, n) => <TR key={n}><TD className="font-mono">{s.location.code}</TD><TD>{s.item.sku}</TD><TD>{s.lot ? `${s.lot.lotNumber}${s.lot.expiryDate ? ` (exp. ${formatDate(s.lot.expiryDate)})` : ""}` : "—"}</TD><TD className="text-right tabular-nums">{formatQuantity(s.quantity, s.item.uom)}</TD></TR>)}</TBody>
            </Table>
          )}
        </Card>
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Recent bin movements</h2>
          {!moves.ok ? <LoadFailure status={moves.status} message={moves.message} what="movements" /> : moves.data.length === 0 ? <p className="text-sm text-muted-foreground">None yet.</p> : (
            <Table>
              <THead><tr><TH>When</TH><TH>Kind</TH><TH>Item</TH><TH>From → to</TH><TH className="text-right">Qty</TH></tr></THead>
              <TBody>{moves.data.map((m) => <TR key={m.id}><TD><LocalTime iso={m.createdAt} /></TD><TD>{humanize(m.kind)}</TD><TD>{m.sku}{m.lotNumber ? ` · ${m.lotNumber}` : ""}</TD><TD className="font-mono">{m.from ?? "·"} → {m.to ?? "·"}</TD><TD className="text-right tabular-nums">{formatQuantity(m.quantity)}</TD></TR>)}</TBody>
            </Table>
          )}
        </Card>
      </div>
    </>
  );
}

import Link from "next/link";
import { Unlock } from "lucide-react";

import { getAvailability, listReservableSources, listReservations, type ReservationView } from "../../../../src/server/modules/inventory/reservation-service";
import { ReservationForm } from "../../../../components/features/inventory/reservation-form";
import { PostAction } from "../../../../components/features/shared/post-action";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { ReservationStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadWarehouses } from "../../../../lib/server/lookups";

export const metadata = { title: "Availability & reservations · Operis" };

type AvailabilityRow = Awaited<ReturnType<typeof getAvailability>>[number];

export default async function AvailabilityPage() {
  const ctx = await getPageContext();
  if (!ctx.can("stock:read")) return <AccessDenied what="stock availability" />;
  const canManage = ctx.can("reservation:manage");
  const [avail, reservations] = await Promise.all([
    load<AvailabilityRow[]>(() => getAvailability(ctx.session)),
    load<{ rows: ReservationView[] }>(() => listReservations(ctx.session, { status: "active", limit: 200 })),
  ]);

  // Options for the form, in the user's branch scope (the API re-checks everything on submit).
  let sources: Awaited<ReturnType<typeof listReservableSources>> = { orderLines: [], jobs: [] };
  let warehouses: { id: string; name: string; branchId: string }[] = [];
  if (canManage) {
    const [src, wh] = await Promise.all([listReservableSources(ctx.session), loadWarehouses(ctx)]);
    sources = src;
    warehouses = wh.list.filter((w) => w.isActive).map((w) => ({ id: w.id, name: w.name, branchId: w.branchId }));
  }

  return (
    <>
      <PageHeader title="Availability & reservations" description="Available = on hand minus what is set aside for open orders and jobs. A reservation stops the same stock being promised twice; it shrinks as goods are dispatched or issued against it." />
      {canManage ? <section className="mb-5"><h2 className="mb-2 text-sm font-semibold">Reserve stock</h2><ReservationForm orderLines={sources.orderLines} jobs={sources.jobs} warehouses={warehouses} /></section> : null}

      <section className="mb-5" aria-labelledby="rs-h">
        <h2 id="rs-h" className="mb-2 text-sm font-semibold">Active reservations</h2>
        {!reservations.ok ? <LoadFailure status={reservations.status} message={reservations.message} what="reservations" /> : reservations.data.rows.length === 0 ? (
          <EmptyState title="Nothing reserved">Reservations you make appear here.</EmptyState>
        ) : (
          <Card>
            <Table>
              <THead><tr><TH>For</TH><TH>Item</TH><TH>Warehouse</TH><TH className="text-right">Reserved</TH><TH className="text-right">Used</TH><TH className="text-right">Still held</TH><TH>Status</TH><TH><span className="sr-only">Actions</span></TH></tr></THead>
              <TBody>
                {reservations.data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD>{r.source.type === "sales_order_line" ? <Link href={`/orders/${r.source.salesOrderId}`} className="text-primary hover:underline">{r.source.orderNumber}</Link> : <Link href={`/production/jobs/${r.source.jobId}`} className="text-primary hover:underline">{r.source.jobNumber}</Link>}</TD>
                    <TD>{r.item.sku}</TD>
                    <TD>{r.warehouse.name}</TD>
                    <TD className="text-right">{r.quantity} {r.item.uom}</TD>
                    <TD className="text-right">{r.consumed}</TD>
                    <TD className="text-right font-medium">{r.held}</TD>
                    <TD><ReservationStatusBadge status={r.status} /></TD>
                    <TD>{canManage ? <PostAction path={`/api/v1/reservations/${r.id}/release`} label="Release" icon={<Unlock />} variant="outline" title="Release this reservation?" description="The stock it still holds becomes available to others." reason={{ field: "reason", label: "Reason", minLength: 3 }} confirmLabel="Release" /> : null}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      </section>

      <section aria-labelledby="av-h">
        <h2 id="av-h" className="mb-2 text-sm font-semibold">Availability</h2>
        {!avail.ok ? <LoadFailure status={avail.status} message={avail.message} what="availability" /> : avail.data.length === 0 ? (
          <EmptyState title="No stock records">Receive stock to see availability.</EmptyState>
        ) : (
          <Card>
            <Table>
              <THead><tr><TH>Item</TH><TH>Warehouse</TH><TH className="text-right">On hand</TH><TH className="text-right">Reserved</TH><TH className="text-right">Available</TH></tr></THead>
              <TBody>
                {avail.data.map((a) => (
                  <TR key={`${a.itemId}:${a.warehouseId}`}>
                    <TD><span className="font-medium">{a.sku}</span><span className="block text-xs text-muted-foreground">{a.name}</span></TD>
                    <TD>{a.warehouseName}</TD>
                    <TD className="text-right">{a.onHand} {a.uom}</TD>
                    <TD className="text-right">{a.held}</TD>
                    <TD className="text-right font-medium">{a.available}{a.overCommitted !== "0" ? <span className="block text-xs text-status-danger">over-committed by {a.overCommitted}</span> : null}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      </section>
    </>
  );
}

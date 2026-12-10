import { getSupplierScorecard, listSupplierReviews, type SupplierScorecard } from "../../../../../src/server/modules/suppliers/supplier-performance-service";
import { SupplierReviewForm } from "../../../../../components/features/suppliers/supplier-review-form";
import { FilterBar, FilterField } from "../../../../../components/features/shared/filter-bar";
import { Card } from "../../../../../components/ui/card";
import { Input } from "../../../../../components/ui/input";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { SupplierQualificationBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";

export const metadata = { title: "Supplier performance · Operis" };

function Measure({ label, value, basis }: { label: string; value: string | null; basis: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold">{value ?? "Not enough data"}</div>
      <div className="text-xs text-muted-foreground">{basis}</div>
    </Card>
  );
}

export default async function SupplierPerformancePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("supplier:read")) return <AccessDenied what="suppliers" />;
  const { id } = await params;
  const sp = await searchParams;
  const res = await load<SupplierScorecard>(() => getSupplierScorecard(ctx.session, id, { from: param(sp.from), to: param(sp.to) }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this supplier's performance" />;
  const c = res.data;
  const reviews = await load<Awaited<ReturnType<typeof listSupplierReviews>>>(() => listSupplierReviews(ctx.session, id));
  return (
    <>
      <PageHeader
        title={<>{c.supplier.name} <SupplierQualificationBadge status={c.supplier.qualificationStatus} /></>}
        crumbs={[{ label: "Suppliers", href: "/suppliers" }, { label: c.supplier.name, href: `/suppliers/${c.supplier.id}` }, { label: "Performance" }]}
        meta={<>
          <span>Risk: {c.supplier.riskLevel ?? "not assessed"}</span>
          <span>Last review: {c.supplier.lastReviewedAt ? formatDate(c.supplier.lastReviewedAt) : "never"}</span>
          <span>Measured {formatDate(c.from)} – {formatDate(c.to)}</span>
        </>}
      />
      <FilterBar resetHref={`/suppliers/${c.supplier.id}/performance`}>
        <FilterField id="from" label="From"><Input id="from" name="from" type="date" defaultValue={c.from} /></FilterField>
        <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={c.to} /></FilterField>
      </FilterBar>
      <div className="mb-6 grid gap-3 sm:grid-cols-4">
        <Measure label="On-time delivery" value={c.onTime.rate === null ? null : `${c.onTime.rate}%`} basis={`${c.onTime.onTime} of ${c.onTime.basis} receipts against dated orders${c.onTime.receiptsWithoutDate ? ` · ${c.onTime.receiptsWithoutDate} undated not counted` : ""}`} />
        <Measure label="Acceptance" value={c.acceptance.rate === null ? null : `${c.acceptance.rate}%`} basis={c.acceptance.received ? `${c.acceptance.accepted} of ${c.acceptance.received} received` : "No receipts"} />
        <Measure label="Lead time (confirmation → first receipt)" value={c.leadTime.averageDays === null ? null : `${c.leadTime.averageDays} days`} basis={c.leadTime.basis ? `${c.leadTime.basis} orders · ${c.leadTime.shortestDays}–${c.leadTime.longestDays} days` : "No confirmed orders received"} />
        <Measure label="Orders placed" value={String(c.orders.placed)} basis={`${c.orders.cancelled} cancelled`} />
      </div>
      <div className="mb-6 grid gap-6 lg:grid-cols-2">
        <section>
          <h2 className="mb-2 text-sm font-semibold">Spend (posted bills, before tax)</h2>
          {c.spend.length === 0 ? <EmptyState title="No bills in this period" /> : (
            <Card><Table>
              <THead><tr><TH>Currency</TH><TH className="text-right">Billed</TH><TH className="text-right">Debit notes</TH><TH className="text-right">Net</TH></tr></THead>
              <TBody>{c.spend.map((s) => (
                <TR key={s.currency}><TD>{s.currency}</TD><TD className="text-right"><Money amount={s.billed} currency={s.currency} /> ({s.bills})</TD><TD className="text-right"><Money amount={s.debitNotes} currency={s.currency} /> ({s.debitNoteCount})</TD><TD className="text-right"><Money amount={s.net} currency={s.currency} /></TD></TR>
              ))}</TBody>
            </Table></Card>
          )}
        </section>
        <section>
          <h2 className="mb-2 text-sm font-semibold">Billed prices</h2>
          {c.prices.length === 0 ? <EmptyState title="No billed items in this period" /> : (
            <Card><Table>
              <THead><tr><TH>Item</TH><TH className="text-right">Last</TH><TH className="text-right">Lowest</TH><TH className="text-right">Highest</TH><TH className="text-right">Bills</TH></tr></THead>
              <TBody>{c.prices.map((p) => (
                <TR key={`${p.itemId}-${p.currency}`}><TD>{p.sku} · {p.name}</TD><TD className="text-right"><Money amount={p.lastPrice} currency={p.currency} /> <span className="text-xs text-muted-foreground">{formatDate(p.lastDate)}</span></TD><TD className="text-right"><Money amount={p.lowest} currency={p.currency} /></TD><TD className="text-right"><Money amount={p.highest} currency={p.currency} /></TD><TD className="text-right">{p.bills}</TD></TR>
              ))}</TBody>
            </Table></Card>
          )}
        </section>
      </div>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Reviews</h2>
        {ctx.can("supplier:evaluate") ? <div className="mb-4"><SupplierReviewForm supplierId={c.supplier.id} /></div> : null}
        {!reviews.ok ? <LoadFailure status={reviews.status} message={reviews.message} what="reviews" /> : reviews.data.reviews.length === 0 ? <EmptyState title="No reviews yet">Until a review is recorded the supplier is &ldquo;not assessed&rdquo;.</EmptyState> : (
          <Card><Table>
            <THead><tr><TH>Date</TH><TH>Qualification</TH><TH>Risk</TH><TH>Quality</TH><TH>Delivery</TH><TH>Service</TH><TH>Findings</TH><TH>By</TH></tr></THead>
            <TBody>{reviews.data.reviews.map((r) => (
              <TR key={r.id}><TD>{formatDate(r.reviewDate)}</TD><TD><SupplierQualificationBadge status={r.qualificationStatus} /></TD><TD>{r.riskLevel ?? "—"}</TD><TD>{r.qualityScore ?? "—"}</TD><TD>{r.deliveryScore ?? "—"}</TD><TD>{r.serviceScore ?? "—"}</TD><TD>{r.notes}</TD><TD>{r.reviewedBy ?? "—"}</TD></TR>
            ))}</TBody>
          </Table></Card>
        )}
      </section>
    </>
  );
}

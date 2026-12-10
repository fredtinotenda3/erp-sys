import Link from "next/link";

import { getApAging } from "../../../../src/server/modules/payables/ap-service";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "AP aging · Operis" };
const BUCKETS = [["current", "Not yet due"], ["d1_30", "1–30"], ["d31_60", "31–60"], ["d61_90", "61–90"], ["d90_plus", "90+"]] as const;

export default async function ApAgingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="the AP aging report" />;
  const asOf = param((await searchParams).asOf) || undefined;
  const res = await load<Awaited<ReturnType<typeof getApAging>>>(() => getApAging(ctx.session, { asOf, branchId: ctx.selectedBranchId ?? undefined }));
  return (
    <>
      <PageHeader title="AP aging" description="What you owe suppliers, by days past due, per currency. Advances (unallocated payments, over-debited bills) are shown beside the buckets, never netted into them." />
      <FilterBar resetHref="/payables/aging"><FilterField id="asOf" label="As of"><Input id="asOf" name="asOf" type="date" defaultValue={asOf ?? ""} /></FilterField></FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the aging report" /> : res.data.rows.length === 0 ? <EmptyState title="Nothing owed">No open bills as of {formatDate(res.data.asOf)}.</EmptyState> : (
        <Card><Table>
          <THead><tr><TH>Supplier</TH><TH>Currency</TH>{BUCKETS.map(([, l]) => <TH key={l} className="text-right">{l}</TH>)}<TH className="text-right">Owed</TH><TH className="text-right">Advances</TH><TH className="text-right">Net</TH></tr></THead>
          <TBody>
            {res.data.rows.map((r) => (
              <TR key={`${r.supplier.id}${r.currency}`}>
                <TD><Link href={`/payables/bills?q=${encodeURIComponent(r.supplier.name)}&show=open`} className="text-primary hover:underline">{r.supplier.name}</Link></TD><TD>{r.currency}</TD>
                {BUCKETS.map(([k]) => <TD key={k} className="text-right"><Money amount={r.buckets[k]} currency={r.currency} /></TD>)}
                <TD className="text-right font-medium"><Money amount={r.outstanding} currency={r.currency} /></TD><TD className="text-right"><Money amount={r.advances} currency={r.currency} /></TD><TD className="text-right"><Money amount={r.netBalance} currency={r.currency} /></TD>
              </TR>
            ))}
            {res.data.totalsByCurrency.map((t) => (
              <TR key={t.currency} className="bg-muted/40 font-semibold">
                <TD>Total</TD><TD>{t.currency}</TD>{BUCKETS.map(([k]) => <TD key={k} className="text-right"><Money amount={t.buckets[k]} currency={t.currency} /></TD>)}
                <TD className="text-right"><Money amount={t.outstanding} currency={t.currency} /></TD><TD className="text-right"><Money amount={t.advances} currency={t.currency} /></TD><TD className="text-right"><Money amount={t.netBalance} currency={t.currency} /></TD>
              </TR>
            ))}
          </TBody>
        </Table></Card>
      )}
    </>
  );
}

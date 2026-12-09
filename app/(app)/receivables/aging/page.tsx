import Link from "next/link";
import { Download } from "lucide-react";

import { getArAging } from "../../../../src/server/modules/receivables/ar-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Select } from "../../../../components/ui/select";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { PrintButton } from "../../../../components/features/shared/print-button";
import { formatDate } from "../../../../lib/format";
import { isUuid } from "../../../../lib/validate";
import { getPageContext, load, param } from "../../../../lib/server/page-context";
import { loadCustomers } from "../../../../lib/server/lookups";
import type { AgingBuckets, ArAgingReport } from "../../../../lib/receivables-types";

export const metadata = { title: "AR aging · Operis" };

const BUCKETS: { key: keyof AgingBuckets; label: string }[] = [
  { key: "current", label: "Not yet due" },
  { key: "d1_30", label: "1–30 days" },
  { key: "d31_60", label: "31–60 days" },
  { key: "d61_90", label: "61–90 days" },
  { key: "d90_plus", label: "Over 90 days" },
];

export default async function ArAgingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:read")) return <AccessDenied what="the AR aging report" />;
  const sp = await searchParams;
  const asOfParam = param(sp.asOf);
  const asOf = asOfParam && /^\d{4}-\d{2}-\d{2}$/.test(asOfParam) ? asOfParam : undefined;
  const cParam = param(sp.customerId);
  const customerId = cParam && isUuid(cParam) ? cParam : undefined;
  const branchId = ctx.selectedBranchId ?? undefined;

  const [report, customers] = await Promise.all([
    load<ArAgingReport>(() => getArAging(ctx.session, { asOf, customerId, branchId })),
    ctx.can("customer:read") ? loadCustomers(ctx) : Promise.resolve(null),
  ]);
  const qs = new URLSearchParams({ ...(asOf ? { asOf } : {}), ...(customerId ? { customerId } : {}), ...(branchId ? { branchId } : {}) }).toString();

  return (
    <>
      <PageHeader
        title="Accounts receivable aging"
        description="What customers owe on issued invoices, by how long it is past due. Each currency is reported separately and never added together. Unapplied payments are shown beside the buckets, not netted into them."
        actions={<>
          <Link href={`/api/v1/reports/ar-aging/export${qs ? `?${qs}` : ""}`} className={buttonVariants({ variant: "outline" })} prefetch={false}><Download /> CSV</Link>
          <PrintButton />
        </>}
      />
      <FilterBar resetHref="/receivables/aging">
        <FilterField id="asOf" label="As of"><Input id="asOf" name="asOf" type="date" defaultValue={asOf ?? ""} /></FilterField>
        {customers?.available ? (
          <FilterField id="customerId" label="Customer">
            <Select id="customerId" name="customerId" defaultValue={customerId ?? ""}>
              <option value="">All customers</option>
              {customers.list.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </FilterField>
        ) : null}
      </FilterBar>

      {!report.ok ? (
        <LoadFailure status={report.status} message={report.message} what="the aging report" />
      ) : report.data.rows.length === 0 ? (
        <EmptyState title="Nothing outstanding">No issued invoice was unpaid as of {formatDate(report.data.asOf)}, and no payment was waiting to be applied.</EmptyState>
      ) : (
        <>
          <p className="mb-2 text-sm text-muted-foreground">As of {formatDate(report.data.asOf)}{branchId ? ` · ${ctx.branchName(branchId)}` : ""}</p>
          <Card className="mb-5">
            <Table>
              <THead>
                <tr>
                  <TH>Customer</TH><TH>Currency</TH>
                  {BUCKETS.map((b) => <TH key={b.key} className="text-right">{b.label}</TH>)}
                  <TH className="text-right">Outstanding</TH><TH className="text-right">Unapplied</TH><TH className="text-right">Net balance</TH>
                </tr>
              </THead>
              <TBody>
                {report.data.rows.map((r) => (
                  <TR key={`${r.customer.id}-${r.currency}`}>
                    <TD>
                      <Link href={`/invoices?customerId=${r.customer.id}&show=open`} className="font-medium text-primary hover:underline">{r.customer.name}</Link>
                      <span className="block text-xs text-muted-foreground">{r.invoiceCount} open invoice{r.invoiceCount === 1 ? "" : "s"}{r.oldestDueDate ? ` · oldest due ${formatDate(r.oldestDueDate)}` : ""}</span>
                    </TD>
                    <TD>{r.currency}</TD>
                    {BUCKETS.map((b) => (
                      <TD key={b.key} className={`text-right ${b.key !== "current" && Number(r.buckets[b.key]) > 0 ? "text-destructive" : ""}`}>
                        {Number(r.buckets[b.key]) === 0 ? <span className="text-muted-foreground">—</span> : <Money amount={r.buckets[b.key]} currency={r.currency} />}
                      </TD>
                    ))}
                    <TD className="text-right font-medium"><Money amount={r.outstanding} currency={r.currency} /></TD>
                    <TD className="text-right">{Number(r.unapplied) === 0 ? <span className="text-muted-foreground">—</span> : <Money amount={r.unapplied} currency={r.currency} />}</TD>
                    <TD className="text-right font-semibold"><Money amount={r.netBalance} currency={r.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>

          <h2 className="mb-2 text-sm font-semibold">Totals by currency</h2>
          <Card>
            <Table>
              <THead>
                <tr>
                  <TH>Currency</TH>
                  {BUCKETS.map((b) => <TH key={b.key} className="text-right">{b.label}</TH>)}
                  <TH className="text-right">Outstanding</TH><TH className="text-right">Unapplied</TH><TH className="text-right">Net balance</TH>
                </tr>
              </THead>
              <TBody>
                {report.data.totalsByCurrency.map((t) => (
                  <TR key={t.currency}>
                    <TD className="font-medium">{t.currency}</TD>
                    {BUCKETS.map((b) => <TD key={b.key} className="text-right"><Money amount={t.buckets[b.key]} currency={t.currency} /></TD>)}
                    <TD className="text-right font-medium"><Money amount={t.outstanding} currency={t.currency} /></TD>
                    <TD className="text-right"><Money amount={t.unapplied} currency={t.currency} /></TD>
                    <TD className="text-right font-semibold"><Money amount={t.netBalance} currency={t.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        </>
      )}
    </>
  );
}

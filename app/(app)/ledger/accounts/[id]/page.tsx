import Link from "next/link";

import { getAccountActivity } from "../../../../../src/server/modules/ledger/ledger-reports";
import { Card } from "../../../../../components/ui/card";
import { Input } from "../../../../../components/ui/input";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";

export const metadata = { title: "Account activity · Operis" };

export default async function AccountActivityPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const { id } = await params;
  const sp = await searchParams;
  const res = await load<Awaited<ReturnType<typeof getAccountActivity>>>(() => getAccountActivity(ctx.session, id, { from: param(sp.from) || undefined, to: param(sp.to) || undefined, branchId: ctx.selectedBranchId ?? undefined }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this account" />;
  const r = res.data;
  return (
    <>
      <PageHeader title={`${r.account.code} · ${r.account.name}`} crumbs={[{ label: "Chart of accounts", href: "/ledger/accounts" }, { label: r.account.code }]} description={`Postings from ${formatDate(r.from)} to ${formatDate(r.to)}, with a running balance (${r.account.type}).`} />
      <FilterBar resetHref={`/ledger/accounts/${id}`}>
        <FilterField id="from" label="From"><Input id="from" name="from" type="date" defaultValue={r.from} /></FilterField>
        <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={r.to} /></FilterField>
      </FilterBar>
      {r.currencies.length === 0 ? <EmptyState title="No postings">Nothing was posted to this account up to {formatDate(r.to)}.</EmptyState> : r.currencies.map((c) => (
        <section key={c.currency} className="mb-6">
          <h2 className="mb-2 text-sm font-semibold">{c.currency} — opening balance <Money amount={c.openingBalance} currency={c.currency} />, closing <Money amount={c.closingBalance} currency={c.currency} /></h2>
          <Card><Table>
            <THead><tr><TH>Date</TH><TH>Entry</TH><TH>Document</TH><TH>Memo</TH><TH className="text-right">Debit</TH><TH className="text-right">Credit</TH><TH className="text-right">Balance</TH></tr></THead>
            <TBody>{c.lines.map((l, i) => (
              <TR key={`${l.entryId}${i}`}><TD>{formatDate(l.entryDate)}</TD><TD><Link href={`/ledger/journals/${l.entryId}`} className="text-primary hover:underline">{l.entryNumber}</Link></TD><TD>{l.sourceRef ?? "Manual"}</TD><TD className="max-w-72 truncate">{l.memo}</TD>
                <TD className="text-right">{Number(l.debit) ? <Money amount={l.debit} currency={c.currency} /> : ""}</TD><TD className="text-right">{Number(l.credit) ? <Money amount={l.credit} currency={c.currency} /> : ""}</TD><TD className="text-right"><Money amount={l.balance} currency={c.currency} /></TD></TR>
            ))}</TBody>
          </Table></Card>
        </section>
      ))}
    </>
  );
}

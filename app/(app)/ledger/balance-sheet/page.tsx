import Link from "next/link";

import { getBalanceSheet } from "../../../../src/server/modules/ledger/ledger-reports";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Balance sheet · Operis" };

type Row = { accountId: string; code: string; name: string; balance: string };

export default async function BalanceSheetPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const asOf = param((await searchParams).asOf) || undefined;
  const res = await load<Awaited<ReturnType<typeof getBalanceSheet>>>(() => getBalanceSheet(ctx.session, { asOf, branchId: ctx.selectedBranchId ?? undefined }));
  const rows = (rs: Row[], currency: string) => rs.map((a) => <TR key={a.accountId}><TD><Link href={`/ledger/accounts/${a.accountId}`} className="hover:underline">{a.code} · {a.name}</Link></TD><TD className="text-right"><Money amount={a.balance} currency={currency} /></TD></TR>);
  return (
    <>
      <PageHeader title="Balance sheet" description="Assets, liabilities and equity as of a date, one statement per currency." />
      <FilterBar resetHref="/ledger/balance-sheet"><FilterField id="asOf" label="As of"><Input id="asOf" name="asOf" type="date" defaultValue={asOf ?? ""} /></FilterField></FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the balance sheet" /> : res.data.currencies.length === 0 ? <EmptyState title="Nothing posted yet">Entries appear as documents are committed.</EmptyState> : res.data.currencies.map((c) => (
        <section key={c.currency} className="mb-6 max-w-3xl">
          <h2 className="mb-2 text-sm font-semibold">{c.currency} — as of {formatDate(res.data.asOf)}</h2>
          {!c.balanced ? <Notice tone="danger" className="mb-2">Assets don&apos;t equal liabilities plus equity. This should be impossible; contact support.</Notice> : null}
          <Card><Table><TBody>
            <TR className="bg-muted/40 font-medium"><TD colSpan={2}>Assets</TD></TR>
            {rows(c.assets, c.currency)}
            <TR className="font-semibold"><TD>Total assets</TD><TD className="text-right"><Money amount={c.totalAssets} currency={c.currency} /></TD></TR>
            <TR className="bg-muted/40 font-medium"><TD colSpan={2}>Liabilities</TD></TR>
            {rows(c.liabilities, c.currency)}
            <TR className="font-semibold"><TD>Total liabilities</TD><TD className="text-right"><Money amount={c.totalLiabilities} currency={c.currency} /></TD></TR>
            <TR className="bg-muted/40 font-medium"><TD colSpan={2}>Equity</TD></TR>
            {rows(c.equity, c.currency)}
            <TR><TD>Earnings to date <span className="text-xs text-muted-foreground">(not yet closed to retained earnings)</span></TD><TD className="text-right"><Money amount={c.earningsToDate} currency={c.currency} /></TD></TR>
            <TR className="font-semibold"><TD>Total equity</TD><TD className="text-right"><Money amount={c.totalEquity} currency={c.currency} /></TD></TR>
          </TBody></Table></Card>
        </section>
      ))}
    </>
  );
}

import Link from "next/link";

import { getTrialBalance } from "../../../../src/server/modules/ledger/ledger-reports";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Trial balance · Operis" };

export default async function TrialBalancePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const asOf = param((await searchParams).asOf) || undefined;
  const res = await load<Awaited<ReturnType<typeof getTrialBalance>>>(() => getTrialBalance(ctx.session, { asOf, branchId: ctx.selectedBranchId ?? undefined }));
  return (
    <>
      <PageHeader title="Trial balance" description={`Every account's balance${ctx.selectedBranchId ? ` for ${ctx.branchName(ctx.selectedBranchId)}` : ""}, one statement per currency (nothing is converted).`} />
      <FilterBar resetHref="/ledger/trial-balance"><FilterField id="asOf" label="As of"><Input id="asOf" name="asOf" type="date" defaultValue={asOf ?? ""} /></FilterField></FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the trial balance" /> : res.data.currencies.length === 0 ? <EmptyState title="Nothing posted yet">Entries appear as invoices, payments and bills are committed.</EmptyState> : res.data.currencies.map((c) => (
        <section key={c.currency} className="mb-6">
          <h2 className="mb-2 text-sm font-semibold">{c.currency} — as of {formatDate(res.data.asOf)}</h2>
          {!c.balanced ? <Notice tone="danger" className="mb-2">Debits and credits differ. This should be impossible; contact support.</Notice> : null}
          <Card><Table>
            <THead><tr><TH>Code</TH><TH>Account</TH><TH>Type</TH><TH className="text-right">Debit</TH><TH className="text-right">Credit</TH></tr></THead>
            <TBody>
              {c.lines.map((l) => (
                <TR key={l.accountId}><TD className="font-mono">{l.code}</TD><TD><Link href={`/ledger/accounts/${l.accountId}`} className="text-primary hover:underline">{l.name}</Link></TD><TD className="capitalize">{l.type}</TD>
                  <TD className="text-right">{Number(l.debit) ? <Money amount={l.debit} currency={c.currency} /> : ""}</TD><TD className="text-right">{Number(l.credit) ? <Money amount={l.credit} currency={c.currency} /> : ""}</TD></TR>
              ))}
              <TR className="font-semibold"><TD /><TD>Total</TD><TD /><TD className="text-right"><Money amount={c.totalDebit} currency={c.currency} /></TD><TD className="text-right"><Money amount={c.totalCredit} currency={c.currency} /></TD></TR>
            </TBody>
          </Table></Card>
        </section>
      ))}
    </>
  );
}

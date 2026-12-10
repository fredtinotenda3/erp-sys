import Link from "next/link";
import { Plus } from "lucide-react";

import { listBankEntries, type BankEntryView } from "../../../../src/server/modules/bank/bank-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { BankEntryStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Bank entries · Operis" };
const PAGE_SIZE = 50;
const KIND: Record<string, string> = { receipt: "Money in", payment: "Money out", transfer: "Transfer" };

export default async function BankEntriesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:read")) return <AccessDenied what="bank entries" />;
  const page = Math.max(1, Number.parseInt(param((await searchParams).page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: BankEntryView[] }>(() => listBankEntries(ctx.session, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Bank entries" crumbs={[{ label: "Bank & cash", href: "/bank" }, { label: "Entries" }]} description="Bank charges, interest, owner funding and transfers between your own accounts: money that no invoice, bill or payment records." actions={ctx.can("bank:entry") ? <Link href="/bank/entries/new" className={buttonVariants()}><Plus /> New entry</Link> : null} />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="bank entries" /> : res.data.rows.length === 0 ? <EmptyState title="No bank entries">Entries you post appear here.</EmptyState> : (
        <>
          <Card><Table>
            <THead><tr><TH>Entry</TH><TH>Date</TH><TH>Type</TH><TH>Account</TH><TH>Other side</TH><TH>Description</TH><TH>Status</TH><TH className="text-right">Amount</TH></tr></THead>
            <TBody>{res.data.rows.map((e) => (
              <TR key={e.id}>
                <TD><Link href={`/bank/entries/${e.id}`} className="font-medium text-primary hover:underline">{e.entryNumber}</Link></TD>
                <TD>{formatDate(e.entryDate)}</TD>
                <TD>{KIND[e.kind] ?? e.kind}</TD>
                <TD>{e.bankAccount.name}</TD>
                <TD>{e.toBankAccount ? e.toBankAccount.name : e.counterAccount ? `${e.counterAccount.code} · ${e.counterAccount.name}` : "—"}</TD>
                <TD>{e.description}</TD>
                <TD><BankEntryStatusBadge status={e.status} /></TD>
                <TD className="text-right"><Money amount={e.amount} currency={e.currency} /></TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <Pagination basePath="/bank/entries" params={{}} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}

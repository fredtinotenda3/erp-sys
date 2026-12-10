import Link from "next/link";

import { listDebitNotes, type DebitNoteView } from "../../../../src/server/modules/payables/debit-note-service";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { DebitNoteStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Debit notes · Operis" };
const PAGE_SIZE = 25;

export default async function DebitNotesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="debit notes" />;
  const page = Math.max(1, Number.parseInt(param((await searchParams).page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: DebitNoteView[] }>(() => listDebitNotes(ctx.session, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Debit notes" description="Reductions of what you owe on a posted bill (returns, price corrections). Start one from the bill." />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="debit notes" /> : res.data.rows.length === 0 ? <EmptyState title="No debit notes">Debit notes you raise appear here.</EmptyState> : (
        <>
          <Card><Table>
            <THead><tr><TH>Debit note</TH><TH>Supplier</TH><TH>Bill</TH><TH>Reason</TH><TH>Status</TH><TH>Issued</TH><TH className="text-right">Total</TH></tr></THead>
            <TBody>{res.data.rows.map((n) => (
              <TR key={n.id}>
                <TD><Link href={`/payables/debit-notes/${n.id}`} className="font-medium text-primary hover:underline">{n.debitNoteNumber ?? "Draft"}</Link></TD>
                <TD>{n.supplier.name}</TD>
                <TD><Link href={`/payables/bills/${n.bill.id}`} className="hover:underline">{n.bill.billNumber}</Link></TD>
                <TD className="max-w-64 truncate">{n.reason}</TD>
                <TD><DebitNoteStatusBadge status={n.status} /></TD>
                <TD>{n.issueDate ? formatDate(n.issueDate) : "—"}</TD>
                <TD className="text-right"><Money amount={n.total} currency={n.currency} /></TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <Pagination basePath="/payables/debit-notes" params={{}} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}

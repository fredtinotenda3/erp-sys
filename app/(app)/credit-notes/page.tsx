import Link from "next/link";

import { CREDIT_NOTE_STATUS_VALUES, listCreditNotes, type CreditNoteStatus, type CreditNoteView } from "../../../src/server/modules/receivables/credit-note-service";
import { Card } from "../../../components/ui/card";
import { Input } from "../../../components/ui/input";
import { Select } from "../../../components/ui/select";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { CreditNoteStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { Pagination } from "../../../components/features/shared/pagination";
import { formatDate, humanize } from "../../../lib/format";
import { getPageContext, load, param } from "../../../lib/server/page-context";

export const metadata = { title: "Credit notes · Operis" };
const PAGE_SIZE = 25;

export default async function CreditNotesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:read")) return <AccessDenied what="credit notes" />;
  const sp = await searchParams;
  const sParam = param(sp.status);
  const status = sParam && (CREDIT_NOTE_STATUS_VALUES as readonly string[]).includes(sParam) ? (sParam as CreditNoteStatus) : undefined;
  const search = param(sp.q)?.trim() || undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: CreditNoteView[] }>(() =>
    listCreditNotes(ctx.session, { status, search, branchId: ctx.selectedBranchId ?? undefined, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
  );

  return (
    <>
      <PageHeader
        title="Credit notes"
        description="A credit note corrects an issued invoice — returned or short-shipped goods, or a price correction — without changing the invoice. Raise one from the invoice."
      />
      <FilterBar resetHref="/credit-notes">
        <FilterField id="q" label="Credit note, invoice or customer"><Input id="q" name="q" defaultValue={search ?? ""} /></FilterField>
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {CREDIT_NOTE_STATUS_VALUES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
          </Select>
        </FilterField>
      </FilterBar>
      {!res.ok ? (
        <LoadFailure status={res.status} message={res.message} what="credit notes" />
      ) : res.data.rows.length === 0 ? (
        <EmptyState title={status || search ? "No credit notes match" : "No credit notes yet"}>Open an issued invoice and choose Credit to raise one.</EmptyState>
      ) : (
        <>
          <Card>
            <Table>
              <THead><tr><TH>Credit note</TH><TH>Invoice</TH><TH>Customer</TH><TH>Status</TH><TH>Issued</TH><TH className="text-right">Total</TH></tr></THead>
              <TBody>
                {res.data.rows.map((c) => (
                  <TR key={c.id}>
                    <TD><Link href={`/credit-notes/${c.id}`} className="font-medium text-primary hover:underline">{c.creditNoteNumber ?? "Draft"}</Link></TD>
                    <TD><Link href={`/invoices/${c.invoice.id}`} className="hover:underline">{c.invoice.invoiceNumber}</Link></TD>
                    <TD>{c.customer.name}</TD>
                    <TD><CreditNoteStatusBadge status={c.status} /></TD>
                    <TD>{c.issueDate ? formatDate(c.issueDate) : "—"}</TD>
                    <TD className="text-right"><Money amount={c.total} currency={c.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
          <Pagination basePath="/credit-notes" params={{ status, q: search }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}

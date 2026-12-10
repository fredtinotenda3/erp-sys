import Link from "next/link";
import { Plus } from "lucide-react";

import { listJournals, type JournalView } from "../../../../src/server/modules/ledger/ledger-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Select } from "../../../../components/ui/select";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate, humanize } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Journals · Operis" };
const PAGE_SIZE = 50;
const SOURCES = ["manual", "invoice", "credit_note", "customer_payment", "customer_refund", "supplier_invoice", "debit_note", "supplier_payment", "bank_entry", "fixed_asset", "depreciation"];

export default async function JournalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const sp = await searchParams;
  const q = param(sp.q)?.trim() || undefined;
  const from = param(sp.from) || undefined;
  const to = param(sp.to) || undefined;
  const src = param(sp.source);
  const sourceType = src && SOURCES.includes(src) ? src : undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: JournalView[] }>(() => listJournals(ctx.session, { search: q, from, to, sourceType, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Journals" description="Every ledger entry, automatic (from documents) and manual. Entries never change: corrections are reversals." actions={ctx.can("gl:journal") ? <Link href="/ledger/journals/new" className={buttonVariants()}><Plus /> New journal</Link> : null} />
      <FilterBar resetHref="/ledger/journals">
        <FilterField id="q" label="Search"><Input id="q" name="q" defaultValue={q ?? ""} placeholder="JE-, INV-, BILL-, memo" /></FilterField>
        <FilterField id="source" label="Source"><Select id="source" name="source" defaultValue={sourceType ?? ""}><option value="">All</option>{SOURCES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
        <FilterField id="from" label="From"><Input id="from" name="from" type="date" defaultValue={from ?? ""} /></FilterField>
        <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={to ?? ""} /></FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="journals" /> : res.data.rows.length === 0 ? <EmptyState title="No journal entries">Entries appear as documents are issued, posted and paid.</EmptyState> : (
        <>
          <Card><Table>
            <THead><tr><TH>Entry</TH><TH>Date</TH><TH>Source</TH><TH>Memo</TH><TH className="text-right">Amount</TH></tr></THead>
            <TBody>{res.data.rows.map((j) => (
              <TR key={j.id}>
                <TD><Link href={`/ledger/journals/${j.id}`} className="font-medium text-primary hover:underline">{j.entryNumber}</Link>{j.reverses ? <span className="block text-xs text-muted-foreground">reverses {j.reverses.entryNumber}</span> : j.reversedBy ? <span className="block text-xs text-muted-foreground">reversed by {j.reversedBy.entryNumber}</span> : null}</TD>
                <TD>{formatDate(j.entryDate)}</TD>
                <TD>{j.sourceLink ? <Link href={j.sourceLink} className="hover:underline">{j.sourceRef}</Link> : humanize(j.sourceType)}{j.sourceEvent === "void" ? " (void)" : ""}</TD>
                <TD className="max-w-96 truncate">{j.memo}</TD>
                <TD className="text-right"><Money amount={j.total} currency={j.currency} /></TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <Pagination basePath="/ledger/journals" params={{ q, from, to, source: sourceType }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}

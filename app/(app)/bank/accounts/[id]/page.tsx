import Link from "next/link";
import { Plus } from "lucide-react";

import { getCashbook, listStatements, type CashbookView } from "../../../../../src/server/modules/bank/bank-service";
import { StatementImportForm } from "../../../../../components/features/bank/bank-forms";
import { AccountActiveToggle } from "../../../../../components/features/bank/account-toggle";
import { buttonVariants } from "../../../../../components/ui/button";
import { Card } from "../../../../../components/ui/card";
import { Input } from "../../../../../components/ui/input";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../../components/features/shared/filter-bar";
import { formatDate, humanize } from "../../../../../lib/format";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";

export const metadata = { title: "Bank account · Operis" };
const SOURCE_PATH: Record<string, string> = {
  invoice: "/invoices", credit_note: "/credit-notes", customer_payment: "/payments", customer_refund: "/refunds",
  supplier_invoice: "/payables/bills", debit_note: "/payables/debit-notes", supplier_payment: "/payables/payments", bank_entry: "/bank/entries",
};

export default async function BankAccountPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:read")) return <AccessDenied what="bank accounts" />;
  const { id } = await params;
  const sp = await searchParams;
  const from = param(sp.from);
  const to = param(sp.to);
  const res = await load<CashbookView>(() => getCashbook(ctx.session, id, { from, to }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this bank account" />;
  const cb = res.data;
  const a = cb.account;
  const statements = await load<Awaited<ReturnType<typeof listStatements>>>(() => listStatements(ctx.session, id));
  return (
    <>
      <PageHeader
        title={a.name}
        crumbs={[{ label: "Bank & cash", href: "/bank" }, { label: a.name }]}
        meta={<>
          <span>{a.kind === "cash" ? "Cash box" : "Bank account"} · {a.currency}</span>
          <span>Ledger: <Link className="text-primary hover:underline" href={`/ledger/accounts/${a.ledgerAccount.id}`}>{a.ledgerAccount.code} · {a.ledgerAccount.name}</Link></span>
          {a.bankName || a.accountReference ? <span>{[a.bankName, a.accountReference].filter(Boolean).join(" ")}</span> : null}
          {a.reconcileFrom ? <span>Reconciling from {formatDate(a.reconcileFrom)}</span> : null}
          {a.branchId ? <span>Branch: {ctx.branchName(a.branchId)}</span> : null}
        </>}
        actions={<>
          {ctx.can("bank:entry") && a.isActive ? <Link href={`/bank/entries/new?bankAccountId=${a.id}`} className={buttonVariants()}><Plus /> Bank entry</Link> : null}
          {ctx.can("bank:manage") ? <AccountActiveToggle id={a.id} isActive={a.isActive} /> : null}
        </>}
      />

      <section className="mb-8">
        <h2 className="mb-2 text-sm font-semibold">Cashbook</h2>
        <FilterBar resetHref={`/bank/accounts/${a.id}`}>
          <FilterField id="from" label="From"><Input id="from" name="from" type="date" defaultValue={cb.from} /></FilterField>
          <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={cb.to} /></FilterField>
        </FilterBar>
        <Card><Table>
          <THead><tr><TH>Date</TH><TH>Entry</TH><TH>Source</TH><TH>Details</TH><TH className="text-right">Money in</TH><TH className="text-right">Money out</TH><TH className="text-right">Balance</TH><TH>Cleared</TH></tr></THead>
          <TBody>
            <TR className="text-muted-foreground"><TD>{formatDate(cb.from)}</TD><TD colSpan={5}>Opening balance</TD><TD className="text-right"><Money amount={cb.openingBalance} currency={a.currency} /></TD><TD /></TR>
            {cb.lines.map((l) => (
              <TR key={l.journalLineId}>
                <TD>{formatDate(l.entryDate)}</TD>
                <TD><Link className="text-primary hover:underline" href={`/ledger/journals/${l.entryId}`}>{l.entryNumber}</Link></TD>
                <TD>{l.sourceId && SOURCE_PATH[l.sourceType] ? <Link className="text-primary hover:underline" href={`${SOURCE_PATH[l.sourceType]}/${l.sourceId}`}>{l.sourceRef ?? humanize(l.sourceType)}</Link> : humanize(l.sourceType)}</TD>
                <TD>{l.memo ?? "—"}</TD>
                <TD className="text-right">{l.moneyIn ? <Money amount={l.moneyIn} currency={a.currency} /> : null}</TD>
                <TD className="text-right">{l.moneyOut ? <Money amount={l.moneyOut} currency={a.currency} /> : null}</TD>
                <TD className="text-right"><Money amount={l.balance} currency={a.currency} /></TD>
                <TD>{l.cleared ? "Yes" : "—"}</TD>
              </TR>
            ))}
            <TR className="font-medium"><TD>{formatDate(cb.to)}</TD><TD colSpan={5}>Closing balance</TD><TD className="text-right"><Money amount={cb.closingBalance} currency={a.currency} /></TD><TD /></TR>
          </TBody>
        </Table></Card>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Statements and reconciliation</h2>
        {ctx.can("bank:reconcile") ? <Card className="mb-4 p-4"><StatementImportForm bankAccountId={a.id} currency={a.currency} /></Card> : null}
        {!statements.ok ? <LoadFailure status={statements.status} message={statements.message} what="statements" /> : statements.data.length === 0 ? <EmptyState title="No statements imported">Import the bank&apos;s statement CSV to reconcile.</EmptyState> : (
          <Card><Table>
            <THead><tr><TH>Period</TH><TH>File</TH><TH className="text-right">Opening</TH><TH className="text-right">Closing</TH><TH className="text-right">Lines</TH><TH className="text-right">Unmatched</TH><TH>Reconciled</TH></tr></THead>
            <TBody>{statements.data.map((s) => (
              <TR key={s.id}>
                <TD><Link className="font-medium text-primary hover:underline" href={`/bank/statements/${s.id}`}>{formatDate(s.periodStart)} – {formatDate(s.periodEnd)}</Link></TD>
                <TD>{s.fileName ?? "—"}</TD>
                <TD className="text-right"><Money amount={s.openingBalance} currency={a.currency} /></TD>
                <TD className="text-right"><Money amount={s.closingBalance} currency={a.currency} /></TD>
                <TD className="text-right">{s.lineCount}</TD>
                <TD className="text-right">{s.unmatched}</TD>
                <TD>{s.reconciledAt ? formatDate(new Date(s.reconciledAt).toISOString().slice(0, 10)) : "No"}</TD>
              </TR>
            ))}</TBody>
          </Table></Card>
        )}
      </section>
    </>
  );
}

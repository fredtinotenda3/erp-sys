import Link from "next/link";

import { getBooksStatus, type BooksStatus } from "../../../../src/server/modules/ledger/period-close-service";
import { BooksLockForm, CloseYearForm, ReopenYearForm } from "../../../../components/features/ledger/close-books-forms";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Close the books · Operis" };

export default async function CloseBooksPage() {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const res = await load<BooksStatus>(() => getBooksStatus(ctx.session));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the books status" />;
  const s = res.data;
  const canClose = ctx.can("gl:close");
  const closedYears = [...new Set(s.yearCloses.filter((y) => y.status === "closed").map((y) => y.fiscalYear))];
  return (
    <>
      <PageHeader title="Periods and year-end" description="Lock the books through a date so nothing can post into a reviewed period, and close each year into Retained earnings." />
      <Card className="mb-6 p-4">
        <p className="mb-3 text-sm">{s.closedThrough ? <>The books are <strong>closed through {formatDate(s.closedThrough)}</strong>: no document or journal can post on or before that date.</> : "No period is locked."}</p>
        {canClose ? <BooksLockForm current={s.closedThrough} /> : null}
      </Card>
      {canClose ? (
        <Card className="mb-6 p-4">
          <h2 className="mb-2 text-sm font-semibold">Year-end close</h2>
          <CloseYearForm defaultYear={new Date().getUTCFullYear() - 1} />
          {ctx.session.role === "OWNER_ADMIN" && closedYears.length ? <div className="mt-4 border-t border-border pt-4"><ReopenYearForm years={closedYears} /></div> : null}
        </Card>
      ) : null}
      <section className="mb-6">
        <h2 className="mb-2 text-sm font-semibold">Closed years</h2>
        {s.yearCloses.length === 0 ? <p className="text-sm text-muted-foreground">None yet.</p> : (
          <Card><Table>
            <THead><tr><TH>Year</TH><TH>Currency</TH><TH className="text-right">Net income</TH><TH>Status</TH><TH>Closing entry</TH><TH>By</TH></tr></THead>
            <TBody>{s.yearCloses.map((y) => (
              <TR key={y.id}><TD>{y.fiscalYear}</TD><TD>{y.currency}</TD><TD className="text-right"><Money amount={y.netIncome} currency={y.currency} /></TD><TD>{y.status === "closed" ? "Closed" : `Reopened: ${y.reopenReason}`}</TD>
                <TD>{y.closingEntry ? <Link className="text-primary hover:underline" href={`/ledger/journals/${y.closingEntry.id}`}>{y.closingEntry.entryNumber}</Link> : "—"}{y.reopeningEntry ? <> · <Link className="text-primary hover:underline" href={`/ledger/journals/${y.reopeningEntry.id}`}>{y.reopeningEntry.entryNumber}</Link></> : null}</TD><TD>{y.closedBy ?? "—"}</TD></TR>
            ))}</TBody>
          </Table></Card>
        )}
      </section>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Lock history</h2>
        <Card><Table>
          <THead><tr><TH>When</TH><TH>Closed through</TH><TH>Reason</TH><TH>By</TH></tr></THead>
          <TBody>{s.history.map((h) => <TR key={h.id}><TD>{new Date(h.at).toISOString().slice(0, 16).replace("T", " ")}</TD><TD>{h.closedThrough ? formatDate(h.closedThrough) : "Open"}</TD><TD>{h.reason}</TD><TD>{h.by ?? "—"}</TD></TR>)}</TBody>
        </Table></Card>
      </section>
    </>
  );
}

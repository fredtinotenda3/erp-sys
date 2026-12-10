import Link from "next/link";
import { CheckCheck, Wand2 } from "lucide-react";

import { getMatchCandidates, getStatement, type StatementView } from "../../../../../src/server/modules/bank/bank-service";
import { StatementLineActions, UndoLineButton, type OpenLedgerLine } from "../../../../../components/features/bank/bank-forms";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { StatementLineStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import { loadLedgerAccountOptions } from "../../../../../lib/server/lookups";

export const metadata = { title: "Bank reconciliation · Operis" };

export default async function StatementPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:read")) return <AccessDenied what="bank statements" />;
  const { id } = await params;
  const res = await load<StatementView>(() => getStatement(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this statement" />;
  const st = res.data;
  const cur = st.bankAccount.currency;
  const rec = st.reconciliation;
  const editable = !st.reconciledAt && ctx.can("bank:reconcile");
  let open: OpenLedgerLine[] = [];
  let suggestions: Record<string, OpenLedgerLine[]> = {};
  let counter: { id: string; label: string }[] = [];
  if (editable) {
    const c = await load<{ open: OpenLedgerLine[]; suggestions: Record<string, OpenLedgerLine[]> }>(() => getMatchCandidates(ctx.session, id));
    if (c.ok) ({ open, suggestions } = c.data);
    if (ctx.can("bank:entry")) counter = (await loadLedgerAccountOptions(ctx)).filter((a) => !["accounts_receivable", "accounts_payable"].includes(a.systemKey ?? "") && a.id !== st.bankAccount.ledgerAccount.id).map((a) => ({ id: a.id, label: a.label }));
  }
  const balanced = Number(rec.difference) === 0;
  const title = `${st.bankAccount.name}: ${formatDate(st.periodStart)} – ${formatDate(st.periodEnd)}`;
  return (
    <>
      <PageHeader
        title={title}
        crumbs={[{ label: "Bank & cash", href: "/bank" }, { label: st.bankAccount.name, href: `/bank/accounts/${st.bankAccount.id}` }, { label: "Reconciliation" }]}
        meta={<>
          <span>Opening <Money amount={st.openingBalance} currency={cur} /></span>
          <span>Closing <Money amount={st.closingBalance} currency={cur} /></span>
          <span>{st.counts.matched} matched · {st.counts.excluded} excluded · {st.counts.unmatched} unmatched</span>
          {st.fileName ? <span>{st.fileName}</span> : null}
        </>}
        actions={editable ? <>
          {st.counts.unmatched > 0 ? <PostAction path={`/api/v1/bank/statements/${st.id}/auto-match`} label="Auto-match" icon={<Wand2 />} variant="outline" title="Match the unambiguous lines?" description={`Each unmatched line with exactly one ledger item of the same amount within 10 days is matched. Anything ambiguous is left for you.`} confirmLabel="Auto-match" /> : null}
          <PostAction path={`/api/v1/bank/statements/${st.id}/complete`} label="Complete reconciliation" icon={<CheckCheck />} title="Complete this reconciliation?" description="Allowed only when every line is matched or excluded and the difference is zero. Afterwards the statement and its matches can't change." confirmLabel="Complete" />
        </> : null}
      />
      {st.reconciledAt ? <Notice tone="success" className="mb-4">Reconciled on {formatDate(new Date(st.reconciledAt).toISOString().slice(0, 10))}. This statement and its matches are locked.</Notice> : null}

      <Card className="mb-6 p-4">
        <h2 className="mb-3 text-sm font-semibold">Reconciliation at {formatDate(st.periodEnd)}</h2>
        <dl className="grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
          <div className="flex justify-between"><dt>Statement closing balance</dt><dd><Money amount={rec.statementClosing} currency={cur} /></dd></div>
          <div className="flex justify-between"><dt>Ledger balance ({st.bankAccount.ledgerAccount.code})</dt><dd><Money amount={rec.ledgerBalance} currency={cur} /></dd></div>
          <div className="flex justify-between"><dt>+ Outstanding ledger items ({rec.outstandingItems})</dt><dd><Money amount={rec.outstandingAmount} currency={cur} /></dd></div>
          <div className="flex justify-between"><dt>+ Bank-only items (unmatched or excluded)</dt><dd><Money amount={rec.bankOnlyAmount} currency={cur} /></dd></div>
          <div className="flex justify-between font-medium"><dt>Adjusted bank balance</dt><dd><Money amount={rec.adjustedBank} currency={cur} /></dd></div>
          <div className="flex justify-between font-medium"><dt>Adjusted book balance</dt><dd><Money amount={rec.adjustedBook} currency={cur} /></dd></div>
        </dl>
        <p className={`mt-3 text-sm font-semibold ${balanced ? "text-emerald-700" : "text-destructive"}`}>Difference: <Money amount={rec.difference} currency={cur} />{balanced ? " — balanced" : " — the opening balance or an earlier period doesn't agree with the books"}</p>
      </Card>

      <Card><Table>
        <THead><tr><TH>Date</TH><TH>Description</TH><TH>Reference</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH>Matched to / action</TH></tr></THead>
        <TBody>{st.lines.map((l) => (
          <TR key={l.id}>
            <TD>{formatDate(l.txnDate)}</TD>
            <TD>{l.description}</TD>
            <TD>{l.reference ?? "—"}</TD>
            <TD className="text-right"><Money amount={l.amount} currency={cur} /></TD>
            <TD><StatementLineStatusBadge status={l.status} /></TD>
            <TD>
              {l.status === "matched" ? (
                <span className="flex flex-wrap items-center gap-2 text-sm">{l.matches.map((m) => <Link key={m.id} className="text-primary hover:underline" href={`/ledger/journals/${m.entryId}`}>{m.sourceRef ?? m.entryNumber}</Link>)}{editable ? <UndoLineButton lineId={l.id} /> : null}</span>
              ) : l.status === "excluded" ? (
                <span className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">{l.excludeReason}{editable ? <UndoLineButton lineId={l.id} /> : null}</span>
              ) : editable ? (
                <StatementLineActions line={{ id: l.id, amount: l.amount, description: l.description }} currency={cur} suggestions={suggestions[l.id] ?? []} open={open} counterAccounts={counter} />
              ) : "—"}
            </TD>
          </TR>
        ))}</TBody>
      </Table></Card>
    </>
  );
}

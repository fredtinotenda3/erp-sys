import Link from "next/link";
import { Undo2 } from "lucide-react";

import { getJournal, type JournalView } from "../../../../../src/server/modules/ledger/ledger-service";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, humanize } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";

export const metadata = { title: "Journal entry · Operis" };

export default async function JournalPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const { id } = await params;
  const res = await load<JournalView>(() => getJournal(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this journal entry" />;
  const j = res.data;
  const canReverse = j.sourceType === "manual" && !j.reverses && !j.reversedBy && ctx.can("gl:journal");
  return (
    <>
      <PageHeader
        title={j.entryNumber}
        crumbs={[{ label: "Journals", href: "/ledger/journals" }, { label: j.entryNumber }]}
        meta={<>
          <span>Date: {formatDate(j.entryDate)}</span>
          <span>Currency: {j.currency}</span>
          <span>Source: {j.sourceLink ? <Link href={j.sourceLink} className="text-primary hover:underline">{j.sourceRef}</Link> : humanize(j.sourceType)}{j.sourceEvent === "void" ? " (void)" : ""}</span>
          <span>Branch: {j.branchId ? ctx.branchName(j.branchId) : "Organization-wide"}</span>
          {j.reverses ? <span>Reverses <Link href={`/ledger/journals/${j.reverses.id}`} className="text-primary hover:underline">{j.reverses.entryNumber}</Link></span> : null}
          {j.reversedBy ? <span>Reversed by <Link href={`/ledger/journals/${j.reversedBy.id}`} className="text-primary hover:underline">{j.reversedBy.entryNumber}</Link></span> : null}
        </>}
        actions={canReverse ? <PostAction path={`/api/v1/ledger/journals/${j.id}/reverse`} label="Reverse" icon={<Undo2 />} variant="outline" title="Reverse this journal?" description="A new entry, dated today, mirrors every line with debit and credit swapped. The original stays on record." reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Post reversal" /> : null}
      />
      <p className="mb-3 text-sm">{j.memo}</p>
      <Card><Table>
        <THead><tr><TH>#</TH><TH>Account</TH><TH>Memo</TH><TH className="text-right">Debit</TH><TH className="text-right">Credit</TH></tr></THead>
        <TBody>
          {j.lines.map((l) => (
            <TR key={l.lineNo}><TD>{l.lineNo}</TD><TD><Link href={`/ledger/accounts/${l.account.id}`} className="hover:underline">{l.account.code} · {l.account.name}</Link></TD><TD>{l.memo}</TD>
              <TD className="text-right">{Number(l.debit) ? <Money amount={l.debit} currency={j.currency} /> : ""}</TD><TD className="text-right">{Number(l.credit) ? <Money amount={l.credit} currency={j.currency} /> : ""}</TD></TR>
          ))}
          <TR className="font-semibold"><TD /><TD /><TD className="text-right">Total</TD><TD className="text-right"><Money amount={j.total} currency={j.currency} /></TD><TD className="text-right"><Money amount={j.total} currency={j.currency} /></TD></TR>
        </TBody>
      </Table></Card>
    </>
  );
}

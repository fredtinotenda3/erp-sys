import Link from "next/link";
import { Ban } from "lucide-react";

import { getBankEntry, type BankEntryView } from "../../../../../src/server/modules/bank/bank-service";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { BankEntryStatusBadge } from "../../../../../components/ui/status-badge";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";

export const metadata = { title: "Bank entry · Operis" };
const KIND: Record<string, string> = { receipt: "Money in", payment: "Money out", transfer: "Transfer" };

export default async function BankEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:read")) return <AccessDenied what="bank entries" />;
  const { id } = await params;
  const res = await load<BankEntryView>(() => getBankEntry(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this bank entry" />;
  const e = res.data;
  return (
    <>
      <PageHeader
        title={<>{e.entryNumber} <BankEntryStatusBadge status={e.status} /></>}
        crumbs={[{ label: "Bank & cash", href: "/bank" }, { label: "Entries", href: "/bank/entries" }, { label: e.entryNumber }]}
        meta={<>
          <span>{KIND[e.kind] ?? e.kind}</span>
          <span>Date: {formatDate(e.entryDate)}</span>
          <span>Amount: <Money amount={e.amount} currency={e.currency} /></span>
          <span>{e.kind === "transfer" ? "From" : "Account"}: <Link className="text-primary hover:underline" href={`/bank/accounts/${e.bankAccount.id}`}>{e.bankAccount.name}</Link></span>
          {e.toBankAccount ? <span>To: <Link className="text-primary hover:underline" href={`/bank/accounts/${e.toBankAccount.id}`}>{e.toBankAccount.name}</Link></span> : null}
          {e.counterAccount ? <span>{e.kind === "receipt" ? "From" : "For"}: {e.counterAccount.code} · {e.counterAccount.name}</span> : null}
          {e.reference ? <span>Reference: {e.reference}</span> : null}
          <span><Link className="text-primary hover:underline" href={`/ledger/journals?source=bank_entry&q=${encodeURIComponent(e.entryNumber)}`}>Ledger postings</Link></span>
        </>}
        actions={e.status === "posted" && ctx.can("bank:entry") ? <PostAction path={`/api/v1/bank/entries/${e.id}/void`} label="Void" icon={<Ban />} variant="outline" title="Void this entry?" description="The ledger posting is reversed. A matched entry must be unmatched from its statement first." reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Void entry" /> : null}
      />
      <p className="text-sm">{e.description}</p>
      {e.status === "void" ? <Notice tone="warning" className="mt-4">Voided: {e.voidReason}</Notice> : null}
    </>
  );
}

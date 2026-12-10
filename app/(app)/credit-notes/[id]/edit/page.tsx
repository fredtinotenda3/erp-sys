import { redirect } from "next/navigation";

import { getCreditableLines, getCreditNote, type CreditNoteView } from "../../../../../src/server/modules/receivables/credit-note-service";
import { CreditNoteForm, type CreditableLine } from "../../../../../components/features/receivables/credit-note-form";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load } from "../../../../../lib/server/page-context";

export const metadata = { title: "Edit credit note · Operis" };

export default async function EditCreditNotePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("credit_note:create")) return <AccessDenied what="editing credit notes" />;
  const { id } = await params;
  const res = await load<CreditNoteView>(() => getCreditNote(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this credit note" />;
  const cn = res.data;
  if (cn.status !== "draft") redirect(`/credit-notes/${cn.id}`);
  const c = await load<{ lines: CreditableLine[] }>(() => getCreditableLines(ctx.session, cn.invoice.id));
  if (!c.ok) return <LoadFailure status={c.status} message={c.message} what="the invoice" />;
  // This draft's own amounts count as already credited; add them back for the form.
  const own = new Map(cn.lines.map((l) => [l.invoiceLineId, l]));
  const lines = c.data.lines.map((l) => {
    const mine = own.get(l.invoiceLineId);
    return mine ? { ...l, remainingCreditable: String(Math.round((Number(l.remainingCreditable) + Number(mine.lineTotal)) * 1e4) / 1e4) } : l;
  });
  return (
    <>
      <PageHeader title="Edit draft credit note" crumbs={[{ label: "Credit notes", href: "/credit-notes" }, { label: "Draft", href: `/credit-notes/${cn.id}` }, { label: "Edit" }]} description={`Against ${cn.invoice.invoiceNumber} for ${cn.customer.name}.`} />
      <CreditNoteForm
        invoiceId={cn.invoice.id}
        currency={cn.currency}
        lines={lines}
        creditNoteId={cn.id}
        initial={{ reason: cn.reason, rows: Object.fromEntries(cn.lines.map((l) => [l.invoiceLineId, { quantity: l.quantity, unitPrice: l.unitPrice, returnToStock: l.returnToStock }])) }}
      />
    </>
  );
}

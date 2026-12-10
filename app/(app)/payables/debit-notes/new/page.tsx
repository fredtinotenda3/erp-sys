import { getDebitableLines } from "../../../../../src/server/modules/payables/debit-note-service";
import { DebitNoteForm } from "../../../../../components/features/payables/payables-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Notice } from "../../../../../components/ui/notice";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";

export const metadata = { title: "New debit note · Operis" };

export default async function NewDebitNotePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("debit_note:create")) return <AccessDenied what="raising debit notes" />;
  const billId = param((await searchParams).billId);
  if (!billId) return <Notice tone="info">Start a debit note from the bill it reduces.</Notice>;
  const res = await load<Awaited<ReturnType<typeof getDebitableLines>>>(() => getDebitableLines(ctx.session, billId));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the bill" />;
  const d = res.data;
  return (
    <>
      <PageHeader title="New debit note" crumbs={[{ label: "Bills", href: "/payables/bills" }, { label: d.bill.billNumber ?? "Bill", href: `/payables/bills/${d.bill.id}` }, { label: "Debit note" }]} />
      {d.bill.status !== "posted" ? <Notice tone="warning">Only a posted bill can be debited.</Notice> : (
        <DebitNoteForm billId={d.bill.id} billNumber={d.bill.billNumber ?? ""} currency={d.bill.currency} lines={d.lines.filter((l) => Number(l.remainingTotal) > 0)} />
      )}
    </>
  );
}

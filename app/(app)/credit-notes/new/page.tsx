import { getCreditableLines } from "../../../../src/server/modules/receivables/credit-note-service";
import { CreditNoteForm, type CreditableLine } from "../../../../components/features/receivables/credit-note-form";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { isUuid } from "../../../../lib/validate";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "New credit note · Operis" };

type Creditable = { invoice: { id: string; invoiceNumber: string | null; status: string; currency: string; customer: { name: string } }; creditable: boolean; lines: CreditableLine[] };

export default async function NewCreditNotePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("credit_note:create")) return <AccessDenied what="raising credit notes" />;
  const invoiceId = param((await searchParams).invoiceId);
  if (!invoiceId || !isUuid(invoiceId)) return <LoadFailure status={404} message="Open an issued invoice and choose Credit." what="the invoice" />;
  const res = await load<Creditable>(() => getCreditableLines(ctx.session, invoiceId));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the invoice" />;
  const { invoice, creditable, lines } = res.data;
  return (
    <>
      <PageHeader
        title="New credit note"
        crumbs={[{ label: "Invoices", href: "/invoices" }, { label: invoice.invoiceNumber ?? "Invoice", href: `/invoices/${invoice.id}` }, { label: "Credit" }]}
        description={`Against ${invoice.invoiceNumber} for ${invoice.customer.name}. It is saved as a draft; issuing it gives it a number and reduces what the customer owes.`}
      />
      {creditable ? (
        <CreditNoteForm invoiceId={invoice.id} currency={invoice.currency} lines={lines} />
      ) : (
        <Notice tone="warning">Only an issued invoice can be credited (this one is {invoice.status}).</Notice>
      )}
    </>
  );
}

import Link from "next/link";
import { Ban } from "lucide-react";

import { getSupplierPayment, type SupplierPaymentView } from "../../../../../src/server/modules/payables/supplier-payment-service";
import { getSupplierAccount } from "../../../../../src/server/modules/payables/ap-service";
import { AllocateSupplierPaymentForm, RecordSupplierPaymentForm, type OpenBill } from "../../../../../components/features/payables/payables-forms";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { SupplierPaymentStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS } from "../../../../../lib/receivables-types";

export const metadata = { title: "Supplier payment · Operis" };

export default async function SupplierPaymentPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="supplier payments" />;
  const { id } = await params;
  const res = await load<SupplierPaymentView>(() => getSupplierPayment(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this payment" />;
  const p = res.data;
  const title = p.paymentNumber ?? "Draft payment";
  let openBills: OpenBill[] = [];
  if (p.status !== "void" && ctx.can("supplier_payment:record")) {
    const acct = await load<Awaited<ReturnType<typeof getSupplierAccount>>>(() => getSupplierAccount(ctx.session, p.supplier.id));
    if (acct.ok) openBills = (acct.data.balances.find((b) => b.currency === p.currency)?.openBills ?? []).filter((b) => b.branchId === p.branchId).map((b) => ({ id: b.id, billNumber: b.billNumber, supplierReference: b.supplierReference, dueDate: b.dueDate, outstanding: b.outstanding }));
  }
  return (
    <>
      <PageHeader
        title={<>{title} <SupplierPaymentStatusBadge status={p.status} /></>}
        crumbs={[{ label: "Supplier payments", href: "/payables/payments" }, { label: title }]}
        meta={<>
          <span>Supplier: {p.supplier.name}</span>
          <span>Amount: <Money amount={p.amount} currency={p.currency} /></span>
          <span>Paid by: {PAYMENT_METHOD_LABELS[p.method] ?? p.method}</span>
          {p.reference ? <span>Reference: {p.reference}</span> : null}
          <span>Branch: {ctx.branchName(p.branchId)}</span>
          {p.paidOn ? <span>Paid on: {formatDate(p.paidOn)}</span> : null}
        </>}
        actions={p.status !== "void" && ctx.can("supplier_payment:void") ? <PostAction path={`/api/v1/payables/payments/${p.id}/void`} label="Void" icon={<Ban />} variant="outline" title="Void this payment?" description={p.status === "recorded" ? "Use this if the money never reached the supplier. Every allocation is released and the ledger posting is reversed." : "The draft is kept on record."} reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Void payment" /> : null}
      />
      {p.status === "void" ? <Notice tone="warning" className="mb-4">Voided: {p.voidReason}</Notice> : null}
      {p.status === "draft" && ctx.can("supplier_payment:record") ? (
        <section className="mb-6"><h2 className="mb-2 text-sm font-semibold">Record the payment</h2><RecordSupplierPaymentForm paymentId={p.id} amount={p.amount} currency={p.currency} bills={openBills} /></section>
      ) : null}
      {p.status === "recorded" && p.unallocated && Number(p.unallocated) > 0 && ctx.can("supplier_payment:record") ? (
        <Card className="mb-6 p-4"><h2 className="mb-3 text-sm font-semibold">Unallocated: <Money amount={p.unallocated} currency={p.currency} /></h2><AllocateSupplierPaymentForm paymentId={p.id} unallocated={p.unallocated} currency={p.currency} bills={openBills} /></Card>
      ) : null}
      <section><h2 className="mb-2 text-sm font-semibold">Allocated to bills</h2>
        {p.allocations.length === 0 ? <Card className="p-4 text-sm text-muted-foreground">Not allocated to any bill.</Card> : (
          <Card><Table><THead><tr><TH>Bill</TH><TH>Their invoice</TH><TH className="text-right">Amount</TH><TH>Counts</TH></tr></THead><TBody>
            {p.allocations.map((a) => <TR key={a.id}><TD><Link href={`/payables/bills/${a.supplierInvoiceId}`} className="text-primary hover:underline">{a.billNumber}</Link></TD><TD>{a.supplierReference}</TD><TD className="text-right"><Money amount={a.amount} currency={p.currency} /></TD><TD>{a.counts ? "Yes" : "No (payment void)"}</TD></TR>)}
          </TBody></Table></Card>
        )}
      </section>
    </>
  );
}

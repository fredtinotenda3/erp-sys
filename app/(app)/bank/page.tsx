import Link from "next/link";
import { ArrowLeftRight } from "lucide-react";

import { listBankAccounts, type BankAccountView } from "../../../src/server/modules/bank/bank-service";
import { NewBankAccountForm } from "../../../components/features/bank/bank-forms";
import { buttonVariants } from "../../../components/ui/button";
import { Card } from "../../../components/ui/card";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { ActiveBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { getPageContext, load, param } from "../../../lib/server/page-context";
import { loadCurrencies, loadLedgerAccountOptions } from "../../../lib/server/lookups";

export const metadata = { title: "Bank & cash · Operis" };

export default async function BankAccountsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:read")) return <AccessDenied what="bank and cash accounts" />;
  const showInactive = param((await searchParams).inactive) === "1";
  const res = await load<BankAccountView[]>(() => listBankAccounts(ctx.session, { includeInactive: showInactive }));
  const [assets, currencies] = ctx.can("bank:manage") ? await Promise.all([loadLedgerAccountOptions(ctx, ["asset"]), loadCurrencies()]) : [[], []];
  const usable = assets.filter((a) => !["accounts_receivable", "accounts_payable", "tax_input", "tax_output"].includes(a.systemKey ?? ""));
  return (
    <>
      <PageHeader
        title="Bank & cash"
        description="Each account's balance is its ledger account's balance in the account's currency: what the books say is there. Reconcile against bank statements to prove it."
        actions={<>
          {ctx.can("bank:entry") ? <Link href="/bank/entries" className={buttonVariants({ variant: "outline" })}><ArrowLeftRight /> Bank entries</Link> : null}
          <Link href={showInactive ? "/bank" : "/bank?inactive=1"} className={buttonVariants({ variant: "ghost" })}>{showInactive ? "Hide inactive" : "Show inactive"}</Link>
        </>}
      />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="bank accounts" /> : res.data.length === 0 ? <EmptyState title="No bank or cash accounts yet">Add one below. Until then, payments post to the system Cash or Bank account by method.</EmptyState> : (
        <Card className="mb-6"><Table>
          <THead><tr><TH>Account</TH><TH>Kind</TH><TH>Ledger account</TH><TH>Bank</TH><TH>Reconcile from</TH><TH>Status</TH><TH className="text-right">Book balance</TH></tr></THead>
          <TBody>{res.data.map((a) => (
            <TR key={a.id}>
              <TD><Link href={`/bank/accounts/${a.id}`} className="font-medium text-primary hover:underline">{a.name}</Link></TD>
              <TD>{a.kind === "cash" ? "Cash" : "Bank"}</TD>
              <TD>{a.ledgerAccount.code} · {a.ledgerAccount.name}</TD>
              <TD>{[a.bankName, a.accountReference].filter(Boolean).join(" ") || "—"}</TD>
              <TD>{a.reconcileFrom ?? "—"}</TD>
              <TD><ActiveBadge active={a.isActive} /></TD>
              <TD className="text-right"><Money amount={a.bookBalance} currency={a.currency} /></TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
      {ctx.can("bank:manage") ? (
        <section><h2 className="mb-2 text-sm font-semibold">Add a bank or cash account</h2>
          <NewBankAccountForm assetAccounts={usable.map((a) => ({ id: a.id, label: a.label }))} currencies={currencies.map((c) => c.code)} branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))} />
        </section>
      ) : null}
    </>
  );
}

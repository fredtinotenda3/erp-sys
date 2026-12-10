import Link from "next/link";
import { DatabaseZap } from "lucide-react";

import { countUnpostedDocuments, listAccounts } from "../../../../src/server/modules/ledger/ledger-service";
import { AccountEditor, NewAccountForm } from "../../../../components/features/ledger/ledger-forms";
import { PostAction } from "../../../../components/features/shared/post-action";
import { Badge } from "../../../../components/ui/badge";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Chart of accounts · Operis" };
const TYPE_ORDER = ["asset", "liability", "equity", "income", "expense"];

export default async function AccountsPage() {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the chart of accounts" />;
  const res = await load<Awaited<ReturnType<typeof listAccounts>>>(() => listAccounts(ctx.session, { includeInactive: true }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the chart of accounts" />;
  const pending = await load<{ pending: number }>(() => countUnpostedDocuments(ctx.session));
  const rows = [...res.data].sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.code.localeCompare(b.code));
  return (
    <>
      <PageHeader title="Chart of accounts" description="Accounts marked “system” are posted to automatically by invoices, payments, bills and their corrections; you can rename them but not remove them." />
      {pending.ok && pending.data.pending > 0 ? (
        <Notice tone="info" className="mb-4">
          {pending.data.pending} document{pending.data.pending === 1 ? " was" : "s were"} committed before the ledger existed and {pending.data.pending === 1 ? "has" : "have"} no journal yet.{" "}
          {ctx.can("gl:manage") ? <PostAction path="/api/v1/ledger/backfill" label="Post them now" icon={<DatabaseZap />} variant="outline" title="Post the missing journals?" description="Each document posts exactly once, dated as the document, oldest first. Safe to run again." /> : null}
        </Notice>
      ) : null}
      {ctx.can("gl:manage") ? <Card className="mb-4 p-4"><NewAccountForm /></Card> : null}
      <Card>
        <Table>
          <THead><tr><TH>Code</TH><TH>Name</TH><TH>Type</TH><TH>Status</TH><TH className="text-right"><span className="sr-only">Actions</span></TH></tr></THead>
          <TBody>
            {rows.map((a) => (
              <TR key={a.id} className={a.isActive ? undefined : "text-muted-foreground"}>
                <TD className="font-mono">{a.code}</TD>
                <TD><Link href={`/ledger/accounts/${a.id}`} className="text-primary hover:underline">{a.name}</Link></TD>
                <TD className="capitalize">{a.type}</TD>
                <TD className="space-x-1">{a.systemKey ? <Badge variant="status-info">System</Badge> : null}{!a.isActive ? <Badge variant="status-neutral">Inactive</Badge> : null}</TD>
                <TD className="text-right">{ctx.can("gl:manage") ? <AccountEditor account={{ id: a.id, code: a.code, name: a.name, isActive: a.isActive, systemKey: a.systemKey }} /> : null}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </Card>
    </>
  );
}

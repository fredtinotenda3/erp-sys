import Link from "next/link";
import { Check, Undo2, X } from "lucide-react";

import { listApprovals } from "../../../src/server/modules/approvals/approval-service";
import { PostAction } from "../../../components/features/shared/post-action";
import { Card } from "../../../components/ui/card";
import { Select } from "../../../components/ui/select";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { EmptyState, LoadFailure } from "../../../components/ui/states";
import { ApprovalStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { formatDateTimeLocal } from "../../../lib/format";
import { getPageContext, load, param } from "../../../lib/server/page-context";

export const metadata = { title: "Approvals · Operis" };
const STATUSES = ["pending", "approved", "rejected", "cancelled"] as const;
type Row = Awaited<ReturnType<typeof listApprovals>>[number];

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  const sp = await searchParams;
  const s = param(sp.status);
  const status = s && (STATUSES as readonly string[]).includes(s) ? s : s === "all" ? undefined : "pending";
  const res = await load<Row[]>(() => listApprovals(ctx.session, { status, limit: 100 }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="approvals" />;
  const decider = ctx.can("approval:decide");
  return (
    <>
      <PageHeader
        title="Approvals"
        description={decider ? "Requests waiting on someone other than the person who asked. Approving lets them go ahead; if the document changes afterwards it needs approving again." : "Your requests and their outcome."}
      />
      <FilterBar resetHref="/approvals">
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? "all"}>
            {STATUSES.map((x) => <option key={x} value={x}>{x[0]!.toUpperCase() + x.slice(1)}</option>)}
            <option value="all">All</option>
          </Select>
        </FilterField>
      </FilterBar>
      {res.data.length === 0 ? (
        <EmptyState title={status === "pending" ? "Nothing waiting" : "No requests"}>Requests appear here when a purchase order, credit note or stocktake needs approval under your organization&apos;s policy.</EmptyState>
      ) : (
        <Card>
          <Table>
            <THead><tr><TH>Document</TH><TH className="text-right">Amount</TH><TH>Requested</TH><TH>Status</TH><TH><span className="sr-only">Actions</span></TH></tr></THead>
            <TBody>
              {res.data.map((r) => {
                const mine = r.requestedById === ctx.session.userId;
                return (
                  <TR key={r.id}>
                    <TD><Link href={r.link} className="font-medium text-primary hover:underline">{r.summary}</Link></TD>
                    <TD className="text-right">{r.amount !== null && r.currency ? <Money amount={r.amount} currency={r.currency} /> : <span className="text-muted-foreground">—</span>}</TD>
                    <TD>{mine ? "You" : (r.requestedByName ?? "Unknown user")}<span className="block text-xs text-muted-foreground">{formatDateTimeLocal(new Date(r.requestedAt).toISOString())}</span></TD>
                    <TD><ApprovalStatusBadge status={r.status} />{r.decisionNote ? <span className="block text-xs text-muted-foreground">{r.decidedByName ? `${r.decidedByName}: ` : ""}{r.decisionNote}</span> : null}</TD>
                    <TD>
                      <div className="flex flex-wrap justify-end gap-2">
                        {r.status === "pending" && decider && !mine ? (
                          <>
                            <PostAction path={`/api/v1/approvals/${r.id}/decide`} label="Approve" icon={<Check />} title="Approve this request?" description={r.summary} extraBody={{ decision: "approve" }} reason={{ field: "note", label: "Note", minLength: 0, hint: "Optional." }} />
                            <PostAction path={`/api/v1/approvals/${r.id}/decide`} label="Reject" icon={<X />} variant="outline" title="Reject this request?" description={r.summary} extraBody={{ decision: "reject" }} reason={{ field: "note", label: "Reason", minLength: 3 }} />
                          </>
                        ) : null}
                        {r.status === "pending" && mine ? <PostAction path={`/api/v1/approvals/${r.id}/cancel`} label="Withdraw" icon={<Undo2 />} variant="outline" title="Withdraw this request?" /> : null}
                      </div>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </Card>
      )}
    </>
  );
}

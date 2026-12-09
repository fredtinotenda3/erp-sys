import { listApprovalPolicies } from "../../../../src/server/modules/approvals/approval-service";
import { ApprovalPolicyForm } from "../../../../components/features/approvals/approval-client";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadCurrencies } from "../../../../lib/server/lookups";

export const metadata = { title: "Approval rules · Operis" };
type Policy = Awaited<ReturnType<typeof listApprovalPolicies>>[number];

export default async function ApprovalSettingsPage() {
  const ctx = await getPageContext();
  if (!ctx.can("approval_policy:manage")) return <AccessDenied what="approval rules" />;
  const [res, currencies] = await Promise.all([load<Policy[]>(() => listApprovalPolicies(ctx.session)), loadCurrencies()]);
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="approval rules" />;
  return (
    <>
      <PageHeader title="Approval rules" description="Choose which documents need a second person's approval before they are committed. Nobody can approve their own request." />
      <div className="max-w-4xl space-y-3">
        {res.data.map((p) => (
          <ApprovalPolicyForm key={p.entityType} entityType={p.entityType} label={p.label} initial={{ isActive: p.isActive, minAmount: p.minAmount, currency: p.currency }} currencies={currencies.map((c) => c.code)} />
        ))}
      </div>
    </>
  );
}

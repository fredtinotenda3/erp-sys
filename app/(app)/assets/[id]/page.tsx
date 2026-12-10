import Link from "next/link";

import { getFixedAsset, type FixedAssetView } from "../../../../src/server/modules/assets/fixed-asset-service";
import { DisposeAssetForm, RunDepreciationForm } from "../../../../components/features/assets/asset-forms";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { AssetStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, humanize } from "../../../../lib/format";
import { isoDateFromToday } from "../../../../lib/receivables-types";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadLedgerAccountOptions } from "../../../../lib/server/lookups";

export const metadata = { title: "Fixed asset · Operis" };

export default async function AssetPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("asset:read")) return <AccessDenied what="the fixed-asset register" />;
  const { id } = await params;
  const res = await load<FixedAssetView>(() => getFixedAsset(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this asset" />;
  const a = res.data;
  const manage = ctx.can("asset:manage") && a.status === "active";
  const proceeds = manage ? (await loadLedgerAccountOptions(ctx, ["asset"])).filter((x) => !["accounts_receivable", "tax_input"].includes(x.systemKey ?? "")).map((x) => ({ id: x.id, label: x.label })) : [];
  const acc = (x: { code: string; name: string } | null) => (x ? `${x.code} · ${x.name}` : "—");
  return (
    <>
      <PageHeader
        title={<>{a.assetNumber} · {a.name} <AssetStatusBadge status={a.status} /></>}
        crumbs={[{ label: "Fixed assets", href: "/assets" }, { label: a.assetNumber }]}
        meta={<>
          <span>{a.category}</span>
          {a.branchId ? <span>Branch: {ctx.branchName(a.branchId)}</span> : null}
          <span>Acquired {formatDate(a.acquisitionDate)} ({humanize(a.source)}{a.sourceBillId ? <> · <Link className="text-primary hover:underline" href={`/payables/bills/${a.sourceBillId}`}>bill</Link></> : null})</span>
          {a.machineId ? <span><Link className="text-primary hover:underline" href={`/production/machines/${a.machineId}`}>Linked machine</Link></span> : null}
          <span><Link className="text-primary hover:underline" href={`/ledger/journals?q=${encodeURIComponent(a.assetNumber)}`}>Ledger postings</Link></span>
        </>}
      />
      {a.description ? <p className="mb-4 text-sm">{a.description}</p> : null}
      {a.status === "disposed" ? <Notice tone="info" className="mb-4">Disposed on {formatDate(a.disposedOn!)} for <Money amount={a.disposalProceeds ?? "0"} currency={a.currency} />: {a.disposalNote}</Notice> : null}
      <div className="mb-6 grid gap-3 sm:grid-cols-4">
        <Card className="p-4"><div className="text-xs text-muted-foreground">Cost</div><div className="text-xl font-semibold"><Money amount={a.cost} currency={a.currency} /></div><div className="text-xs text-muted-foreground">Salvage <Money amount={a.salvageValue} currency={a.currency} /></div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Accumulated depreciation</div><div className="text-xl font-semibold"><Money amount={a.accumulatedDepreciation} currency={a.currency} /></div><div className="text-xs text-muted-foreground">Opening <Money amount={a.openingAccumulated} currency={a.currency} /></div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Net book value</div><div className="text-xl font-semibold"><Money amount={a.netBookValue} currency={a.currency} /></div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Depreciation</div><div className="text-xl font-semibold">{a.monthlyCharge ? <><Money amount={a.monthlyCharge} currency={a.currency} /> / month</> : "None"}</div><div className="text-xs text-muted-foreground">{a.usefulLifeMonths} months from {a.depreciationStart}{a.fullyDepreciated ? " · fully depreciated" : ""}</div></Card>
      </div>
      <Card className="mb-6 p-4 text-sm">
        <div>Asset account: {acc(a.accounts.asset)}</div>
        <div>Accumulated depreciation: {acc(a.accounts.accumulated)}</div>
        <div>Depreciation expense: {acc(a.accounts.expense)}</div>
        {a.accounts.credit ? <div>Cost moved from: {acc(a.accounts.credit)}</div> : null}
      </Card>
      {manage && a.depreciationMethod === "straight_line" && !a.fullyDepreciated ? <Card className="mb-6 p-4"><RunDepreciationForm defaultPeriod={isoDateFromToday().slice(0, 7)} assetId={a.id} /></Card> : null}
      <section className="mb-6">
        <h2 className="mb-2 text-sm font-semibold">Depreciation charged</h2>
        {a.depreciation.length === 0 ? <p className="text-sm text-muted-foreground">None yet.</p> : (
          <Card><Table>
            <THead><tr><TH>Month</TH><TH className="text-right">Charge</TH></tr></THead>
            <TBody>{a.depreciation.map((d) => <TR key={d.id}><TD>{d.period}</TD><TD className="text-right"><Money amount={d.amount} currency={a.currency} /></TD></TR>)}</TBody>
          </Table></Card>
        )}
      </section>
      {manage ? <section><h2 className="mb-2 text-sm font-semibold">Dispose</h2><Card className="p-4"><DisposeAssetForm assetId={a.id} currency={a.currency} proceedsAccounts={proceeds} /></Card></section> : null}
    </>
  );
}

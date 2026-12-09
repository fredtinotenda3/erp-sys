import { Ban, CheckCheck, Play } from "lucide-react";

import { getStocktake, type StocktakeView } from "../../../../../src/server/modules/inventory/stocktake-service";
import { StocktakeCountForm } from "../../../../../components/features/inventory/stocktake-forms";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { AttachmentsPanel } from "../../../../../components/features/attachments/attachments-panel";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { StocktakeStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import { loadCurrencies } from "../../../../../lib/server/lookups";

export const metadata = { title: "Stocktake · Operis" };

export default async function StocktakePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("stock:read")) return <AccessDenied what="stocktakes" />;
  const { id } = await params;
  const res = await load<StocktakeView>(() => getStocktake(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this stocktake" />;
  const st = res.data;
  const open = st.status === "draft" || st.status === "counting";
  // Blind count: counters see expected quantities only once posting is in someone else's hands.
  const showExpected = ctx.can("stocktake:post");
  const currencies = (await loadCurrencies()).map((c) => c.code);

  return (
    <>
      <PageHeader
        title={<>{st.stocktakeNumber} <StocktakeStatusBadge status={st.status} /></>}
        crumbs={[{ label: "Stocktakes", href: "/inventory/stocktakes" }, { label: st.stocktakeNumber }]}
        meta={<>
          <span>Warehouse: {st.warehouse.name}</span>
          <span>{st.isFullCount ? "Full count" : "Cycle count"}</span>
          <span>Counted: {st.progress.counted} / {st.progress.total}</span>
        </>}
        actions={<>
          {st.status === "draft" && ctx.can("stocktake:count") ? (
            <PostAction path={`/api/v1/stocktakes/${st.id}/start`} label="Start counting" icon={<Play />} title="Start counting?" description="This records what the system expects for each item right now. Stock that moves after this is kept: differences are measured against this snapshot." />
          ) : null}
          {st.status === "counting" && ctx.can("stocktake:post") ? (
            <PostAction
              path={`/api/v1/stocktakes/${st.id}/post`}
              label="Post differences"
              icon={<CheckCheck />}
              title="Post the stocktake?"
              description="Every difference becomes a stock adjustment in the ledger, all at once. This can't be undone; a later correction is a new adjustment."
              approval={{ entityType: "stocktake", entityId: st.id }}
            />
          ) : null}
          {open && ctx.can("stocktake:count") ? (
            <PostAction path={`/api/v1/stocktakes/${st.id}/cancel`} label="Cancel" icon={<Ban />} variant="outline" title="Cancel this stocktake?" description="Nothing is posted. Counts are kept on record." reason={{ field: "reason", label: "Reason", minLength: 3 }} confirmLabel="Cancel stocktake" />
          ) : null}
        </>}
      />
      {st.notes ? <Card className="mb-4 p-4 text-sm"><p className="whitespace-pre-wrap">{st.notes}</p></Card> : null}
      {st.status === "cancelled" ? <Notice tone="warning" className="mb-4">Cancelled: {st.cancelReason}</Notice> : null}
      {st.status === "draft" ? <Notice tone="info" className="mb-4">Start counting when the team is ready; that is when expected quantities are captured.</Notice> : null}

      {st.status === "counting" && ctx.can("stocktake:count") ? (
        <StocktakeCountForm stocktakeId={st.id} showExpected={showExpected} currencies={currencies} lines={st.lines.map((l) => ({ itemId: l.itemId, sku: l.sku, name: l.name, uom: l.uom, countedQty: l.countedQty, expectedQty: l.expectedQty }))} />
      ) : (
        <Card>
          <Table>
            <THead><tr><TH>Item</TH><TH className="text-right">Expected</TH><TH className="text-right">Counted</TH><TH className="text-right">Difference</TH></tr></THead>
            <TBody>
              {st.lines.map((l) => (
                <TR key={l.id}>
                  <TD><span className="font-medium">{l.sku}</span><span className="block text-xs text-muted-foreground">{l.name}</span></TD>
                  <TD className="text-right">{st.status === "draft" ? "—" : showExpected || st.status === "posted" ? `${l.expectedQty} ${l.uom}` : "hidden"}</TD>
                  <TD className="text-right">{l.countedQty !== null ? `${l.countedQty} ${l.uom}` : "—"}</TD>
                  <TD className="text-right">{l.varianceQty !== null && (showExpected || st.status === "posted") ? <span className={Number(l.varianceQty) < 0 ? "text-status-danger" : Number(l.varianceQty) > 0 ? "text-status-success" : undefined}>{Number(l.varianceQty) > 0 ? "+" : ""}{l.varianceQty} {l.uom}</span> : "—"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
      <AttachmentsPanel entityType="stocktake" entityId={st.id} canUpload={ctx.can("stocktake:count")} />
    </>
  );
}

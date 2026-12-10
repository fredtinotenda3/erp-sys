import { hasCapability, type Capability } from "../../../../src/server/shared/authz";
import { importTemplate, listImports, type ImportKind } from "../../../../src/server/modules/import/import-service";
import { ImportPanel } from "../../../../components/features/import/import-panel";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDateTimeUtc, humanize } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Data import · Operis" };

const KINDS: { kind: ImportKind; needs: Capability; label: string; description: string }[] = [
  { kind: "items", needs: "item:create", label: "Items", description: "Raw materials, consumables, spares and products. Existing SKUs are never overwritten." },
  { kind: "customers", needs: "customer:create", label: "Customers", description: "One row per customer. A name that already exists is refused (rename one first)." },
  { kind: "suppliers", needs: "supplier:create", label: "Suppliers", description: "One row per supplier. A name that already exists is refused." },
  { kind: "opening_stock", needs: "stock:adjust", label: "Opening stock", description: "What is on hand when you start, per warehouse, at what it is worth. Posted to the stock ledger as a costed adjustment." },
  { kind: "opening_receivables", needs: "invoice:issue", label: "Opening receivables", description: "What customers still owe from before Operis: each row becomes an issued opening-balance invoice that ages and takes payments, posted to Opening balance equity." },
  { kind: "opening_payables", needs: "bill:post", label: "Opening payables", description: "What you still owe suppliers from before Operis: each row becomes a posted opening-balance bill you can pay, posted to Opening balance equity." },
];

export default async function ImportPage() {
  const ctx = await getPageContext();
  if (!ctx.can("data:import")) return <AccessDenied what="data import" />;
  const kinds = KINDS.filter((k) => hasCapability(ctx.session.role, k.needs)).map((k) => ({ kind: k.kind, label: k.label, description: k.description, columns: importTemplate(k.kind).columns }));
  const history = await load<Awaited<ReturnType<typeof listImports>>>(() => listImports(ctx.session));
  return (
    <>
      <PageHeader title="Data import" crumbs={[{ label: "Settings" }, { label: "Data import" }]} description="Bring in master data and opening balances from a spreadsheet. Every row is checked first; a file imports completely or not at all, and importing the same upload twice is impossible." />
      <ImportPanel kinds={kinds} />
      <h2 className="mb-2 mt-8 text-sm font-semibold">Recent imports</h2>
      <Card>
        {history.ok && history.data.length ? (
          <Table>
            <THead><tr><TH>When</TH><TH>What</TH><TH>File</TH><TH className="text-right">Rows</TH></tr></THead>
            <TBody>{history.data.map((h) => <TR key={h.id}><TD>{formatDateTimeUtc(new Date(h.createdAt).toISOString())}</TD><TD>{humanize(h.kind)}</TD><TD>{h.fileName ?? "—"}</TD><TD className="text-right">{h.rowCount}</TD></TR>)}</TBody>
          </Table>
        ) : <p className="p-4 text-sm text-muted-foreground">No imports yet.</p>}
      </Card>
    </>
  );
}

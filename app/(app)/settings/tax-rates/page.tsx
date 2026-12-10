import { getTaxSettings, listTaxRates } from "../../../../src/server/modules/tax/tax-rate-service";
import { NewTaxRateForm, TaxDefaultsForm, TaxRateRowActions } from "../../../../components/features/settings/tax-overhead-forms";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { ActiveBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Tax rates · Operis" };
type Rate = Awaited<ReturnType<typeof listTaxRates>>[number];

export default async function TaxRatesPage() {
  const ctx = await getPageContext();
  if (!ctx.can("tax_rate:manage")) return <AccessDenied what="tax rates" />;
  const [res, settings] = await Promise.all([load<Rate[]>(() => listTaxRates(ctx.session)), getTaxSettings(ctx.session)]);
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="tax rates" />;
  return (
    <>
      <PageHeader title="Tax rates" description="Rates your invoices can use. The default applies to new invoice lines unless someone picks another. A line can carry several taxes. A document keeps the codes and % it was raised with, so changing rates never rewrites issued invoices." />
      <div className="max-w-4xl space-y-4">
        <TaxDefaultsForm pricesIncludeTaxDefault={settings.pricesIncludeTaxDefault} />
        <NewTaxRateForm />
        {res.data.length === 0 ? (
          <EmptyState title="No tax rates">Without rates, invoices carry no tax.</EmptyState>
        ) : (
          <Card>
            <Table>
              <THead><tr><TH>Code</TH><TH>Name</TH><TH className="text-right">Rate</TH><TH>Status</TH><TH><span className="sr-only">Actions</span></TH></tr></THead>
              <TBody>
                {res.data.map((r) => (
                  <TR key={r.id}>
                    <TD className="font-medium">{r.code}{r.isDefault ? <span className="ml-2 text-xs text-primary">Default</span> : null}</TD>
                    <TD>{r.name}</TD>
                    <TD className="text-right">{r.ratePercent}%</TD>
                    <TD><ActiveBadge active={r.isActive} /></TD>
                    <TD><TaxRateRowActions id={r.id} isDefault={r.isDefault} isActive={r.isActive} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  );
}

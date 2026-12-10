import { BinScanner } from "../../../../components/features/inventory/bin-scanner";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied } from "../../../../components/ui/states";
import { getPageContext } from "../../../../lib/server/page-context";

export const metadata = { title: "Scanner · Operis" };

export default async function ScanPage() {
  const ctx = await getPageContext();
  if (!ctx.can("wms:move")) return <AccessDenied what="the bin scanner" />;
  return (
    <>
      <PageHeader title="Bin scanner" crumbs={[{ label: "Bins", href: "/inventory/bins" }]} description="Works with any USB or Bluetooth barcode scanner in keyboard mode: scan, and Enter moves to the next field. Put away, move, pick, or correct a bin. Warehouse totals don't change here — receipts, issues and dispatches do that." />
      <BinScanner />
    </>
  );
}

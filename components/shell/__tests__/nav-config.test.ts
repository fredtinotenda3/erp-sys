import { describe, expect, it } from "vitest";
import { getVisibleNavItems } from "../nav-config";

const labels = (role: Parameters<typeof getVisibleNavItems>[0]) => getVisibleNavItems(role).map((i) => i.label);
const childLabels = (role: Parameters<typeof getVisibleNavItems>[0], parent: string) => getVisibleNavItems(role).find((i) => i.label === parent)?.children.map((c) => c.label) ?? [];

describe("getVisibleNavItems", () => {
  it("everyone sees the Command Centre", () => {
    for (const role of ["OWNER_ADMIN", "OPERATIONS_MANAGER", "PRODUCTION_MANAGER", "INVENTORY_MANAGER", "FINANCE_MANAGER", "VIEWER"] as const) {
      expect(labels(role)).toContain("Command Centre");
    }
  });
  it("lists the finished modules to roles that hold their capability, and hides them from roles that don't", () => {
    for (const l of ["Orders", "Customers", "Quality", "Reports", "Settings"]) expect(labels("OWNER_ADMIN")).toContain(l);
    expect(labels("VIEWER")).toEqual(expect.arrayContaining(["Orders", "Customers", "Quality"]));
    // VIEWER holds finished_goods:read, so Reports is shown with ONLY the FG valuation report,
    // whose money columns are withheld without cost:read (service + page). No cost-only report.
    expect(childLabels("VIEWER", "Reports")).toEqual(["Finished-goods valuation"]);
    expect(labels("VIEWER")).not.toContain("Settings"); // no user:read or audit_log:read
    // INVENTORY_MANAGER dispatches (Milestone 3): it sees Orders read-only, and the Dispatches tab.
    expect(childLabels("INVENTORY_MANAGER", "Orders")).toEqual(["Orders", "Dispatches"]);
    expect(labels("PRODUCTION_OPERATOR")).not.toContain("Orders");
    expect(labels("FINANCE_MANAGER")).toContain("Reports");
  });
  it("settings tabs follow the capability behind each one", () => {
    expect(childLabels("OWNER_ADMIN", "Settings")).toEqual(["Users", "Branches", "Audit log", "Manufacturing profile", "Tax rates", "Approval rules", "Data import"]);
    expect(childLabels("OPERATIONS_MANAGER", "Settings")).not.toContain("Manufacturing profile"); // OWNER_ADMIN only
    expect(childLabels("FINANCE_MANAGER", "Settings")).toContain("Audit log");
    expect(childLabels("PRODUCTION_MANAGER", "Settings")).not.toContain("Audit log");
  });
  it("the shop floor is offered to roles that can record work", () => {
    expect(labels("PRODUCTION_OPERATOR")).toContain("Shop floor");
    expect(labels("VIEWER")).not.toContain("Shop floor");
  });
  it("only offers workflow links the role can actually perform", () => {
    expect(childLabels("VIEWER", "Inventory")).toEqual(["Stock", "Movements", "Availability & reservations", "Stocktakes", "Warehouses", "Material lots", "Finished goods", "Bins"]); // read-only views
    expect(childLabels("INVENTORY_MANAGER", "Inventory")).toContain("Receive stock");
    expect(childLabels("VIEWER", "Production")).not.toContain("New job");
    expect(childLabels("PRODUCTION_MANAGER", "Production")).toContain("New job");
  });
  it("exchange rates are visible to those who may read them, and only to them", () => {
    for (const r of ["OWNER_ADMIN", "OPERATIONS_MANAGER", "FINANCE_MANAGER"] as const) expect(labels(r)).toContain("Exchange rates");
    for (const r of ["PRODUCTION_MANAGER", "INVENTORY_MANAGER", "VIEWER"] as const) expect(labels(r)).not.toContain("Exchange rates");
  });
  it("payables and accounting follow the drafting-vs-committing split", () => {
    expect(childLabels("FINANCE_MANAGER", "Payables")).toEqual(["Bills", "New bill", "Debit notes", "Supplier payments", "Payment runs", "AP aging"]);
    expect(childLabels("OPERATIONS_MANAGER", "Payables")).toContain("New bill");
    for (const r of ["PRODUCTION_MANAGER", "INVENTORY_MANAGER", "VIEWER", "PRODUCTION_OPERATOR"] as const) expect(labels(r)).not.toContain("Payables");
    expect(childLabels("FINANCE_MANAGER", "Accounting")).toContain("New journal");
    for (const r of ["OPERATIONS_MANAGER", "PRODUCTION_MANAGER", "VIEWER"] as const) expect(labels(r)).not.toContain("Accounting");
    expect(childLabels("INVENTORY_MANAGER", "Settings")).not.toContain("Data import");
  });
  it("finance: bank and cash flow are Owner/Finance; budgets and assets also visible to Operations; requisitions for requesters", () => {
    expect(childLabels("FINANCE_MANAGER", "Finance")).toEqual(["Bank & cash", "Bank entries", "Cash-flow forecast", "Budgets", "Fixed assets"]);
    expect(childLabels("OPERATIONS_MANAGER", "Finance")).toEqual(["Budgets", "Fixed assets"]);
    for (const r of ["PRODUCTION_MANAGER", "INVENTORY_MANAGER", "VIEWER", "PRODUCTION_OPERATOR"] as const) expect(labels(r)).not.toContain("Finance");
    expect(childLabels("PRODUCTION_MANAGER", "Purchasing")).toEqual(expect.arrayContaining(["Requisitions", "New requisition"]));
  });
  it("receivables are finance-and-management only, and recording money is Owner/Finance only", () => {
    expect(childLabels("FINANCE_MANAGER", "Receivables")).toEqual(["Invoices", "Credit notes", "Payments", "Refunds", "Record payment", "AR aging"]);
    expect(childLabels("OPERATIONS_MANAGER", "Receivables")).toEqual(["Invoices", "Credit notes", "Payments", "Refunds", "AR aging"]); // no payment:record
    for (const r of ["PRODUCTION_MANAGER", "INVENTORY_MANAGER", "PRODUCTION_OPERATOR", "VIEWER"] as const) expect(labels(r)).not.toContain("Receivables");
  });
  it("scheduling, maintenance, quality management and bins reach the shop-floor roles", () => {
    for (const r of ["OWNER_ADMIN", "OPERATIONS_MANAGER", "PRODUCTION_MANAGER", "INVENTORY_MANAGER", "PRODUCTION_OPERATOR", "VIEWER"] as const) {
      expect(labels(r)).toContain("Planning & scheduling");
      expect(labels(r)).toContain("Maintenance");
    }
    for (const r of ["FINANCE_MANAGER"] as const) expect(labels(r)).not.toContain("Maintenance");
    expect(childLabels("VIEWER", "Quality")).toEqual(["Overview", "Inspections", "Incoming inspection", "Non-conformances", "CAPA", "SPC", "Calibration"]);
    expect(childLabels("INVENTORY_MANAGER", "Inventory")).toEqual(expect.arrayContaining(["Bins", "Scanner"]));
    expect(childLabels("PRODUCTION_MANAGER", "Inventory")).not.toContain("Scanner");
    expect(childLabels("FINANCE_MANAGER", "Accounting")).toEqual(expect.arrayContaining(["Cost centres", "Periods & year-end"]));
  });
  it("returns plain serialisable data", () => {
    expect(() => JSON.stringify(getVisibleNavItems("OWNER_ADMIN"))).not.toThrow();
  });
});

describe("nav: tax, credits, stock control, approvals, planning", () => {
  const items = (role: Parameters<typeof getVisibleNavItems>[0]) => getVisibleNavItems(role).map((i) => i.label);
  it("shows each new screen only to roles holding its capability", () => {
    expect(items("FINANCE_MANAGER")).toContain("Approvals");
    expect(items("VIEWER")).not.toContain("Approvals");
    expect(items("INVENTORY_MANAGER")).toContain("Material planning");
    expect(items("FINANCE_MANAGER")).not.toContain("Material planning");
    const settings = (r: Parameters<typeof getVisibleNavItems>[0]) => getVisibleNavItems(r).find((i) => i.label === "Settings")?.children.map((c) => c.label) ?? [];
    expect(settings("FINANCE_MANAGER")).toContain("Tax rates");
    expect(settings("FINANCE_MANAGER")).not.toContain("Approval rules");
  });
});

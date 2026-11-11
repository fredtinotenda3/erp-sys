// Extended demo scenarios for "Mavuno Packaging Industries (Pvt) Ltd" -- a
// FICTIONAL, synthetic dataset. Runs AFTER the base seed (seed-demo.ts) inside
// seedMavunoDemo, and uses the same discipline:
//   - every record is created through the application's own service functions
//     (never a direct table write), by the persona who really holds the
//     capability (operator records output, quality inspects, production
//     manager dispositions, warehouse transfers, finance adjusts cost, ...);
//   - every record is found by a stable business key first, so a re-run
//     creates nothing new and nothing is ever deleted or reset;
//   - nothing here writes a report figure: valuation, job costing, yield and
//     profitability are all derived by the application from these transactions.
//
// What this file adds on top of the base seed: 13 more production jobs
// (multi-stage routing, partial production, an on-hold job, planned jobs, a
// material shortage), 8 more sales orders (awaiting production, in
// production, ready to ship, partially delivered, delivered, draft), a real
// Bulawayo-branch order served from the depot, in-transit and delivered
// dispatches, finished-goods transfers/adjustments/quarantine, regrind reuse,
// a material return, stock adjustments (shrinkage, recount, consumption),
// reorder situations, corrective actions, cost adjustments, machine
// downtime/maintenance, mould maintenance and machine-time records.
//
// Shop-floor timestamps (output, labour, inspection, downtime) are stamped by
// the services at the moment the seed runs -- those services accept no
// back-dating, and this seed does not bypass them. Dates the services DO
// accept (receipts, FG receipts, dispatches, deliveries, planned job dates,
// order delivery dates, lot expiry) are spread across the previous five weeks.
import { prisma } from "../shared/db";
import type { AuthenticatedSession } from "../modules/iam/session-service";
import { createSalesOrder, confirmSalesOrder } from "../modules/sales/sales-order-service";
import { createJob, transitionJob, completeJob } from "../modules/production/job-service";
import { defineStages, transitionStage } from "../modules/production/stage-service";
import { issueMaterialToJob, returnMaterialFromJob } from "../modules/inventory/material-issue-service";
import { recordLabour } from "../modules/production/labour-service";
import { recordOutput } from "../modules/production/output-service";
import { recordMachineTime } from "../modules/production/machine-time-service";
import { setPlasticsProcessDetail } from "../modules/production/plastics-process-service";
import { recordInspection, recordDisposition } from "../modules/production/quality-service";
import { createCorrectiveAction, updateCorrectiveAction } from "../modules/production/corrective-action-service";
import { createRegrindLot } from "../modules/inventory/regrind-service";
import { receiveFinishedGoods, transferBatch, adjustBatch } from "../modules/inventory/finished-goods-service";
import { adjustStock } from "../modules/inventory/stock-service";
import { recordCostAdjustment } from "../modules/costing/cost-adjustment-service";
import { openDowntime, closeDowntime, scheduleMaintenance, completeMaintenance } from "../modules/production/machine-service";
import { scheduleMouldMaintenance, completeMouldMaintenance } from "../modules/production/mould-service";
import { PRODUCTS } from "./seed-demo-data";
import { demoUuid, bump, day, at, type SeedReport } from "./seed-demo-support";
import { dispatchAndDeliver } from "./seed-demo";

export interface ExtendedCtx {
  sessions: Record<string, AuthenticatedSession>;
  hareBranchId: string;
  bulawayoBranchId: string;
  itemIds: Map<string, string>;
  warehouseIds: Map<string, string>;
  workCentreIds: Map<string, string>;
  machineIds: Map<string, string>;
  mouldIds: Map<string, string>;
  inspectionPlans: Map<string, { planId: string; characteristics: Map<string, string> }>;
  customerIds: Map<string, string>;
  soLines: Map<string, { orderId: string; lineId: string }>;
  report: SeedReport;
  log: (m: string) => void;
}

type RejectReason = "wrong_dimensions" | "damaged" | "paint_defect" | "missing_component" | "other";
type ProcessType = "injection_moulding" | "stretch_blow_moulding" | "extrusion_blow_moulding";

// ---------------------------------------------------------------------------
// Sales orders (extended). Found by (customer, item, quantity), same rule as the base seed.
// ---------------------------------------------------------------------------
interface SoSpec { key: string; customer: string; sku: string; quantity: number; unitPrice: number; branch: "harare" | "bulawayo"; deliveryInDays: number; target: "draft" | "confirmed" }
export const EXTENDED_SALES_ORDERS: SoSpec[] = [
  { key: "so7-mazoe-1l", customer: "Mazoe Valley Bottlers", sku: "FG-PET-BTL-1000", quantity: 12000, unitPrice: 0.165, branch: "harare", deliveryInDays: 14, target: "confirmed" },
  { key: "so8-nyanga-500", customer: "Nyanga Springs Water (Pvt) Ltd", sku: "FG-PET-BTL-500", quantity: 8000, unitPrice: 0.095, branch: "harare", deliveryInDays: 4, target: "confirmed" },
  { key: "so9-chegutu-1500", customer: "Chegutu AgriProcessors", sku: "FG-PET-BTL-1500", quantity: 6000, unitPrice: 0.225, branch: "harare", deliveryInDays: 3, target: "confirmed" },
  { key: "so10-cleanbright-1lc", customer: "CleanBright Chemicals (Pvt) Ltd", sku: "FG-HDPE-BTL-1000C", quantity: 8000, unitPrice: 0.195, branch: "harare", deliveryInDays: 2, target: "confirmed" },
  { key: "so11-matabele-1lc", customer: "Matabeleland Industrial Chemicals", sku: "FG-HDPE-BTL-1000C", quantity: 3000, unitPrice: 0.195, branch: "bulawayo", deliveryInDays: -4, target: "confirmed" },
  { key: "so12-lowveld-2l", customer: "Lowveld Beverages (Pvt) Ltd", sku: "FG-PET-BTL-2000", quantity: 5000, unitPrice: 0.285, branch: "harare", deliveryInDays: 21, target: "draft" },
  { key: "so13-gokwe-jc", customer: "Gokwe Cotton & Oil Processors", sku: "FG-HDPE-JC-5000", quantity: 3000, unitPrice: 0.78, branch: "harare", deliveryInDays: 9, target: "confirmed" },
  { key: "so14-savanna-flip", customer: "Savanna Cosmetics Group", sku: "FG-PP-CAP-FLIP", quantity: 20000, unitPrice: 0.042, branch: "harare", deliveryInDays: 6, target: "confirmed" },
];

async function ensureExtendedSalesOrders(c: ExtendedCtx): Promise<void> {
  const sales = c.sessions.sales!;
  for (const spec of EXTENDED_SALES_ORDERS) {
    const customerId = c.customerIds.get(spec.customer)!;
    const itemId = c.itemIds.get(spec.sku)!;
    const existing = await prisma.salesOrder.findFirst({
      where: { orgId: sales.orgId, customerId, lines: { some: { itemId, quantity: spec.quantity as unknown as number } } },
      include: { lines: true },
    });
    let so: { id: string; status: string; lines: { id: string }[] };
    if (existing) {
      bump(c.report, "sales orders", false);
      so = existing as unknown as typeof so;
    } else {
      so = (await createSalesOrder(sales, {
        branchId: spec.branch === "bulawayo" ? c.bulawayoBranchId : c.hareBranchId,
        customerId, currency: "USD", requestedDeliveryDate: day(spec.deliveryInDays),
        lines: [{ itemId, quantity: spec.quantity, unitPrice: spec.unitPrice }],
      })) as unknown as typeof so;
      bump(c.report, "sales orders", true);
      c.log(`sales order ${spec.key} -> ${spec.customer}`);
    }
    c.soLines.set(spec.key, { orderId: so.id, lineId: so.lines[0]!.id });
    if (spec.target === "confirmed" && so.status === "draft") await confirmSalesOrder(sales, so.id);
  }
}

// ---------------------------------------------------------------------------
// Generic production-job runner.
// ---------------------------------------------------------------------------
interface OutputSpec { good?: number; scrap?: number; reason?: RejectReason; notes?: string }
interface InspectionSpec {
  plan?: string;
  inspected: number; rejected?: number; reason?: RejectReason; notes: string;
  measurements?: Record<string, number>;
  dispositions?: { kind: "scrap" | "rework" | "use_as_is"; qty: number; reason: string }[];
  corrective?: { description: string; assignTo: "operator" | "supervisor" | "quality"; dueInDays: number; finalStatus?: "in_progress" | "completed"; resolution?: string };
}
interface StageSpec {
  name: string; workCentre: string; machine?: string; setup: number; run: number; inspect: boolean;
  process?: { processType: ProcessType; mould: string; targetCycle: number; actualCycle: number; cavities: number; goodCavities: number };
  labour?: { hours: number; rate: number }[];
  machineTime?: { setup: number; run: number };
  block?: { reason: string; resolution: string };
  outputs?: OutputSpec[];
  inspections?: InspectionSpec[];
  /** false = leave the stage running (live, in-progress job). */
  complete?: boolean;
}
interface IssueSpec { sku: string; warehouse: string; qty: number }
interface JobSpec {
  key: string; sku: string; plannedQty: number; priority: "low" | "normal" | "high" | "urgent";
  startDaysAgo: number; endDaysAgo: number; soKey?: string;
  stages?: StageSpec[];
  issues?: IssueSpec[];
  returns?: { sku: string; warehouse: string; qty: number; reason: string }[];
  /** planned = just created; released = routed and released; in_progress = running; on_hold; completed = finished and closed out. */
  terminal: "planned" | "released" | "in_progress" | "on_hold" | "completed";
  holdReason?: string;
  fg?: { qty: number; warehouse: string; disposition?: "available" | "quarantine"; daysAgo: number; notes: string }[];
}

const bomQty = (sku: string, units: number): number => {
  const p = PRODUCTS.find((x) => x.sku === sku)!;
  return p.bom.map(([m, q, , scrapPct]) => ({ m, v: units * q * (1 + (scrapPct ?? 0) / 100) })).reduce((t, x) => t + x.v, 0);
};
const bomLine = (sku: string, material: string, units: number): number => {
  const p = PRODUCTS.find((x) => x.sku === sku)!;
  const [, q, uom, scrapPct] = p.bom.find((l) => l[0] === material)!;
  const raw = units * q * (1 + (scrapPct ?? 0) / 100);
  return uom === "ea" ? Math.ceil(raw) : Math.ceil(raw * 10) / 10;
};
void bomQty;

const LAB = 3.8;

export const EXTENDED_JOBS: JobSpec[] = [
  // ---- 250ml chain: make-to-stock -------------------------------------------------------------------------------
  { key: "K0", sku: "WIP-PET-PFM-250", plannedQty: 12000, priority: "normal", startDaysAgo: 24, endDaysAgo: 23, terminal: "completed",
    issues: [{ sku: "RM-PET-VIRGIN", warehouse: "Raw Materials Warehouse", qty: bomLine("WIP-PET-PFM-250", "RM-PET-VIRGIN", 12000) }],
    stages: [{ name: "Injection Moulding", workCentre: "WC-INJ", machine: "INJ-01", setup: 30, run: 280, inspect: false,
      process: { processType: "injection_moulding", mould: "MLD-PFM-250", targetCycle: 13, actualCycle: 13.4, cavities: 8, goodCavities: 8 },
      labour: [{ hours: 8, rate: LAB }], machineTime: { setup: 30, run: 285 },
      outputs: [{ good: 11850, scrap: 150, reason: "other", notes: "Start-up purge and two short-shot cycles after a screw speed change." }] }],
    fg: [{ qty: 11850, warehouse: "Production WIP Store", daysAgo: 23, notes: "250ml preforms, virgin PET, ready for blow moulding." }] },
  { key: "K1", sku: "FG-PET-BTL-250", plannedQty: 11500, priority: "normal", startDaysAgo: 22, endDaysAgo: 21, terminal: "completed",
    issues: [{ sku: "WIP-PET-PFM-250", warehouse: "Production WIP Store", qty: bomLine("FG-PET-BTL-250", "WIP-PET-PFM-250", 11500) }],
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "ISBM-01", setup: 25, run: 330, inspect: true,
      process: { processType: "stretch_blow_moulding", mould: "MLD-BTL-250", targetCycle: 6.5, actualCycle: 6.9, cavities: 2, goodCavities: 2 },
      labour: [{ hours: 9, rate: LAB }], machineTime: { setup: 25, run: 335 },
      outputs: [{ good: 11380, scrap: 120, reason: "damaged", notes: "Neck-finish ovality on a short run after a mould temperature drift." }],
      inspections: [{ inspected: 11380, rejected: 0, notes: "Visual and weight sampling per shift: no defects found." }] }],
    fg: [{ qty: 11380, warehouse: "Finished Goods Warehouse", daysAgo: 21, notes: "250ml PET bottles, make-to-stock." }] },

  // ---- 1.5L chain for Chegutu (SO9): finished, ready to ship ---------------------------------------------------
  { key: "D0", sku: "WIP-PET-PFM-1.5L", plannedQty: 6400, priority: "normal", startDaysAgo: 20, endDaysAgo: 19, terminal: "completed",
    issues: [{ sku: "RM-PET-VIRGIN", warehouse: "Raw Materials Warehouse", qty: bomLine("WIP-PET-PFM-1.5L", "RM-PET-VIRGIN", 6400) }],
    stages: [{ name: "Injection Moulding", workCentre: "WC-INJ", machine: "INJ-01", setup: 35, run: 260, inspect: true,
      process: { processType: "injection_moulding", mould: "MLD-PFM-1.5L", targetCycle: 15, actualCycle: 15.8, cavities: 6, goodCavities: 6 },
      labour: [{ hours: 7, rate: LAB }, { hours: 4.5, rate: 4.2 }], machineTime: { setup: 35, run: 262 },
      outputs: [{ good: 6320, scrap: 80, reason: "other", notes: "Purge at start and one burnt-preform cycle." }],
      inspections: [{ plan: "PET Preform 1.5L In-Process Inspection", inspected: 6320, rejected: 0, notes: "Preform weight and acetaldehyde within specification.", measurements: { "Preform Weight": 32.6, "Acetaldehyde Content": 3.9 } }] }],
    fg: [{ qty: 6320, warehouse: "Production WIP Store", daysAgo: 19, notes: "1.5L preforms for the Chegutu order." }] },
  { key: "D1", sku: "FG-PET-BTL-1500", plannedQty: 6000, priority: "high", soKey: "so9-chegutu-1500", startDaysAgo: 18, endDaysAgo: 16, terminal: "completed",
    issues: [{ sku: "WIP-PET-PFM-1.5L", warehouse: "Production WIP Store", qty: 6245 }],
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "ISBM-01", setup: 20, run: 420, inspect: true,
      process: { processType: "stretch_blow_moulding", mould: "MLD-BTL-1.5L", targetCycle: 8, actualCycle: 8.3, cavities: 1, goodCavities: 1 },
      labour: [{ hours: 10, rate: LAB }], machineTime: { setup: 20, run: 425 },
      outputs: [{ good: 6060, scrap: 90, reason: "wrong_dimensions", notes: "Uneven base wall on a series of bottles during a mould temperature excursion." }],
      inspections: [{ plan: "PET Bottle 1.5L Finished-Good Inspection", inspected: 6060, rejected: 40, reason: "wrong_dimensions",
        notes: "40 bottles with base wall below the minimum thickness.", measurements: { "Bottle Weight": 31.7, "Wall Thickness (Base)": 0.31, "Top-Load Strength": 128 },
        dispositions: [{ kind: "scrap", qty: 40, reason: "Base wall below minimum; scrapped and routed to regrind." }],
        corrective: { description: "Re-check ISBM-01 mould cooling water temperature before each run; add an hourly base-wall check to the run sheet.", assignTo: "supervisor", dueInDays: 5, finalStatus: "completed", resolution: "Cooling circuit flushed, setpoint verified, hourly base-wall check added to the run sheet." } }] }],
    fg: [{ qty: 6020, warehouse: "Finished Goods Warehouse", daysAgo: 16, notes: "1.5L PET bottles for Chegutu AgriProcessors (SO9); QA-cleared, excludes 40 scrapped at inspection." }] },

  // ---- 500ml chain for Nyanga (SO8): LIVE, partially produced ---------------------------------------------------
  { key: "E0", sku: "WIP-PET-PFM-500", plannedQty: 8600, priority: "normal", startDaysAgo: 14, endDaysAgo: 13, terminal: "completed",
    issues: [{ sku: "RM-PET-VIRGIN", warehouse: "Raw Materials Warehouse", qty: bomLine("WIP-PET-PFM-500", "RM-PET-VIRGIN", 8600) }],
    stages: [{ name: "Injection Moulding", workCentre: "WC-INJ", machine: "INJ-02", setup: 30, run: 240, inspect: true,
      process: { processType: "injection_moulding", mould: "MLD-PFM-500", targetCycle: 14, actualCycle: 14.2, cavities: 8, goodCavities: 8 },
      labour: [{ hours: 7, rate: LAB }], machineTime: { setup: 30, run: 245 },
      outputs: [{ good: 8540, scrap: 60, reason: "other", notes: "Start-up purge." }],
      inspections: [{ plan: "PET Preform 500ml In-Process Inspection", inspected: 8540, rejected: 0, notes: "Weight and neck-finish height in specification.", measurements: { "Preform Weight": 12.5, "Neck Finish Height": 17.1 } }] }],
    fg: [{ qty: 8540, warehouse: "Production WIP Store", daysAgo: 13, notes: "500ml preforms for the Nyanga order." }] },
  { key: "E1", sku: "FG-PET-BTL-500", plannedQty: 8000, priority: "urgent", soKey: "so8-nyanga-500", startDaysAgo: 2, endDaysAgo: -2, terminal: "in_progress",
    issues: [{ sku: "WIP-PET-PFM-500", warehouse: "Production WIP Store", qty: 4100 }],
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "ISBM-01", setup: 25, run: 330, inspect: true, complete: false,
      process: { processType: "stretch_blow_moulding", mould: "MLD-BTL-500", targetCycle: 6.5, actualCycle: 6.8, cavities: 2, goodCavities: 2 },
      labour: [{ hours: 6, rate: LAB }], machineTime: { setup: 25, run: 190 },
      outputs: [{ good: 3980, scrap: 60, reason: "damaged", notes: "Bottles creased at the shoulder at start-up." }],
      inspections: [{ plan: "PET Bottle 500ml Finished-Good Inspection", inspected: 3980, rejected: 85, reason: "wrong_dimensions",
        notes: "85 bottles with thin base wall found at the 2-hour check. Awaiting the Production Manager's disposition decision.",
        measurements: { "Bottle Weight": 12.1, "Wall Thickness (Base)": 0.21, "Top-Load Strength": 92 } }] }],
    fg: [{ qty: 3000, warehouse: "Finished Goods Warehouse", daysAgo: 1, notes: "First partial release of 500ml bottles for the Nyanga order while the run continues." }] },

  // ---- 1L HDPE chemical bottle for CleanBright (SO10): two-stage routing, failed leak test -------------------------
  { key: "F1", sku: "FG-HDPE-BTL-1000C", plannedQty: 8000, priority: "high", soKey: "so10-cleanbright-1lc", startDaysAgo: 12, endDaysAgo: 9, terminal: "completed",
    issues: [
      { sku: "RM-HDPE-VIRGIN", warehouse: "Raw Materials Warehouse", qty: bomLine("FG-HDPE-BTL-1000C", "RM-HDPE-VIRGIN", 8460) },
      { sku: "RM-MB-BLUE", warehouse: "Raw Materials Warehouse", qty: bomLine("FG-HDPE-BTL-1000C", "RM-MB-BLUE", 8460) },
    ],
    returns: [{ sku: "RM-HDPE-VIRGIN", warehouse: "Raw Materials Warehouse", qty: 4.5, reason: "Unused resin returned from the hopper loader after the run." }],
    stages: [
      { name: "Blow Moulding", workCentre: "WC-BLOW", machine: "EBM-01", setup: 30, run: 400, inspect: false,
        process: { processType: "extrusion_blow_moulding", mould: "MLD-HDPE-1LC", targetCycle: 18, actualCycle: 19.1, cavities: 2, goodCavities: 2 },
        labour: [{ hours: 11, rate: LAB }], machineTime: { setup: 30, run: 410 },
        outputs: [{ good: 8300, scrap: 160, reason: "damaged", notes: "Parison drift on cold start; weld-line flash on a run of bottles." }] },
      { name: "Leak Test and Packing", workCentre: "WC-QA", setup: 0, run: 300, inspect: true,
        labour: [{ hours: 6, rate: 3.5 }],
        outputs: [{ good: 8230, scrap: 70, reason: "other", notes: "Leakers found at the leak-test station: weld seam pinholes." }],
        inspections: [{ plan: "HDPE Chemical Bottle 1L Finished-Good Inspection", inspected: 8230, rejected: 130, reason: "other",
          notes: "130 bottles failed the leak test; sampling shows pinholes at the bottom weld seam.",
          measurements: { "Bottle Weight": 45.3, "Wall Thickness (Mid-Body)": 0.78, "Leak Test Pressure Held": 33 },
          dispositions: [
            { kind: "scrap", qty: 80, reason: "Confirmed seam pinholes; unsafe for chemical contents. Scrapped and routed to regrind." },
            { kind: "use_as_is", qty: 50, reason: "Marginal pressure result on retest; released as-is for non-pressurised dry-product use after customer concession." },
          ],
          corrective: { description: "Raise EBM-01 pinch-off temperature setpoint and add an hourly bottom-weld pull test until two consecutive shifts show no leakers.", assignTo: "operator", dueInDays: 4, finalStatus: "in_progress" } }] },
    ],
    fg: [{ qty: 8150, warehouse: "Finished Goods Warehouse", daysAgo: 9, notes: "1L HDPE chemical bottles for CleanBright Chemicals (SO10); QA-cleared, excludes 80 scrapped at leak test." }] },
  { key: "F2", sku: "FG-HDPE-BTL-1000C", plannedQty: 4500, priority: "normal", startDaysAgo: 8, endDaysAgo: 7, terminal: "completed",
    issues: [
      { sku: "RM-HDPE-VIRGIN", warehouse: "Raw Materials Warehouse", qty: bomLine("FG-HDPE-BTL-1000C", "RM-HDPE-VIRGIN", 4500) },
      { sku: "RM-MB-BLUE", warehouse: "Raw Materials Warehouse", qty: bomLine("FG-HDPE-BTL-1000C", "RM-MB-BLUE", 4500) },
    ],
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "EBM-01", setup: 25, run: 230, inspect: true,
      process: { processType: "extrusion_blow_moulding", mould: "MLD-HDPE-1LC", targetCycle: 18, actualCycle: 18.4, cavities: 2, goodCavities: 2 },
      labour: [{ hours: 7, rate: LAB }], machineTime: { setup: 25, run: 235 },
      outputs: [{ good: 4430, scrap: 70, reason: "damaged", notes: "Trim flash on start-up bottles." }],
      inspections: [{ plan: "HDPE Chemical Bottle 1L Finished-Good Inspection", inspected: 4430, rejected: 0, notes: "Leak test and weight sampling passed after the pinch-off correction.",
        measurements: { "Bottle Weight": 45.1, "Wall Thickness (Mid-Body)": 0.77, "Leak Test Pressure Held": 41 } }] }],
    fg: [{ qty: 4430, warehouse: "Finished Goods Warehouse", daysAgo: 7, notes: "1L HDPE chemical bottles, make-to-stock; part transferred to the Bulawayo depot." }] },

  // ---- 2L agro-chemical container: regrind reuse, a blocked stage, and a quarantined partial batch ---------------
  { key: "M1", sku: "FG-HDPE-CHEM-2L", plannedQty: 6000, priority: "normal", startDaysAgo: 6, endDaysAgo: 4, terminal: "completed",
    issues: [
      { sku: "RM-HDPE-VIRGIN", warehouse: "Raw Materials Warehouse", qty: 490.4 },
      { sku: "RM-HDPE-VIRGIN", warehouse: "Regrind and Recycled Materials Store", qty: 13.9 },
      { sku: "RM-MB-GREEN", warehouse: "Raw Materials Warehouse", qty: bomLine("FG-HDPE-CHEM-2L", "RM-MB-GREEN", 6000) },
    ],
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "EBM-01", setup: 40, run: 360, inspect: true,
      process: { processType: "extrusion_blow_moulding", mould: "MLD-HDPE-2LC", targetCycle: 24, actualCycle: 24.9, cavities: 1, goodCavities: 1 },
      block: { reason: "Waiting for green masterbatch to be released from the store.", resolution: "Green masterbatch lot issued; run resumed." },
      labour: [{ hours: 12, rate: LAB }], machineTime: { setup: 40, run: 372 },
      outputs: [{ good: 5880, scrap: 120, reason: "other", notes: "Parison drift and colour streaking at the start of the run; regrind blended at 2.7%." }],
      inspections: [{ inspected: 5880, rejected: 0, notes: "Weight, neck and drop-test sampling passed; shade variance noted on the last 880 units, held pending customer shade approval." }] }],
    fg: [
      { qty: 5000, warehouse: "Finished Goods Warehouse", daysAgo: 4, notes: "2L agro-chemical containers, shade approved." },
      { qty: 880, warehouse: "Quality Quarantine", disposition: "quarantine", daysAgo: 4, notes: "Slight green shade variance on the final part of the run; held until QA and the customer approve the shade." },
    ] },

  // ---- Orders awaiting / delayed in production ---------------------------------------------------------------
  { key: "G1", sku: "FG-HDPE-JC-5000", plannedQty: 3000, priority: "normal", soKey: "so13-gokwe-jc", startDaysAgo: -1, endDaysAgo: -3, terminal: "released",
    stages: [{ name: "Blow Moulding", workCentre: "WC-BLOW", machine: "EBM-01", setup: 45, run: 520, inspect: true }] },
  { key: "H1", sku: "FG-PP-CAP-FLIP", plannedQty: 20000, priority: "urgent", soKey: "so14-savanna-flip", startDaysAgo: 1, endDaysAgo: -3, terminal: "on_hold",
    holdReason: "Mould MLD-CAP-FLIP is out for cavity cleaning and polishing; the run restarts when maintenance signs the mould back in.",
    issues: [{ sku: "RM-PP-VIRGIN", warehouse: "Raw Materials Warehouse", qty: 60 }],
    stages: [{ name: "Injection Moulding", workCentre: "WC-INJ", machine: "INJ-02", setup: 35, run: 260, inspect: true }] },
  { key: "O1", sku: "FG-PP-CAP-28", plannedQty: 100000, priority: "normal", soKey: "so4-food-caps28", startDaysAgo: -4, endDaysAgo: -7, terminal: "planned" },
  { key: "N1", sku: "FG-PET-BTL-750", plannedQty: 9000, priority: "low", startDaysAgo: -8, endDaysAgo: -10, terminal: "planned" },
  { key: "Q1", sku: "FG-HDPE-CHEM-2L", plannedQty: 25000, priority: "normal", startDaysAgo: -6, endDaysAgo: -9, terminal: "planned" },
];

async function runJob(c: ExtendedCtx, j: JobSpec): Promise<string> {
  const orgId = c.sessions.owner!.orgId;
  const productId = c.itemIds.get(j.sku)!;
  const existing = await prisma.productionJob.findFirst({ where: { orgId, productItemId: productId, plannedQty: j.plannedQty } });
  if (existing) { bump(c.report, "jobs", false); return existing.id; }

  const pm = c.sessions.production!, op = c.sessions.operator!, sup = c.sessions.supervisor!, qa = c.sessions.quality!, wh = c.sessions.warehouse!;
  const assignee = { operator: op.userId, supervisor: sup.userId, quality: qa.userId } as const;
  const so = j.soKey ? c.soLines.get(j.soKey) : undefined;
  const id = (k: string) => demoUuid(`ext:${j.key}:${k}`);

  const job = (await createJob(pm, {
    branchId: c.hareBranchId, productItemId: productId, plannedQty: j.plannedQty, priority: j.priority,
    plannedStart: day(-j.startDaysAgo), plannedEnd: day(-j.endDaysAgo),
    ...(so ? { salesOrderLineId: so.lineId } : {}),
  })) as { id: string; jobNumber: string };
  bump(c.report, "jobs", true);
  if (j.terminal === "planned") { c.log(`job ${job.jobNumber} (${j.key}: ${j.sku}, planned)`); return job.id; }

  const stages = (await defineStages(pm, job.id, {
    stages: (j.stages ?? []).map((s) => ({
      name: s.name, workCentreId: c.workCentreIds.get(s.workCentre), ...(s.machine ? { machineId: c.machineIds.get(s.machine) } : {}),
      expectedSetupMinutes: s.setup, expectedRunMinutes: s.run, requiresInspection: s.inspect,
    })),
  })).stages as { id: string }[];
  await transitionJob(pm, job.id, { status: "released" });

  for (const i of j.issues ?? []) {
    await issueMaterialToJob(op, job.id, { clientRequestId: id(`issue:${i.sku}:${i.warehouse}`), materialItemId: c.itemIds.get(i.sku), warehouseId: c.warehouseIds.get(i.warehouse), quantity: i.qty });
  }

  for (let si = 0; si < (j.stages ?? []).length; si++) {
    const s = j.stages![si]!, st = stages[si]!;
    if (!s.outputs && !s.labour) continue; // routed, not started yet
    (s.labour ?? []).forEach(() => undefined);
    let li = 0;
    for (const l of s.labour ?? []) await recordLabour(op, job.id, { clientRequestId: id(`labour:${si}:${li++}`), jobStageId: st.id, hours: l.hours, rate: l.rate, rateCurrency: "USD" });
    await transitionStage(sup, job.id, st.id, { action: "start" });
    if (s.process) {
      await setPlasticsProcessDetail(op, st.id, { processType: s.process.processType, mouldId: c.mouldIds.get(s.process.mould), targetCycleTimeSeconds: s.process.targetCycle, actualCycleTimeSeconds: s.process.actualCycle, totalCavities: s.process.cavities, goodCavities: s.process.goodCavities });
    }
    if (s.block) {
      await transitionStage(sup, job.id, st.id, { action: "block", reason: s.block.reason });
      await transitionStage(sup, job.id, st.id, { action: "unblock", notes: s.block.resolution });
    }
    if (s.machineTime && s.machine) {
      await recordMachineTime(op, job.id, { clientRequestId: id(`mtime:${si}`), jobStageId: st.id, machineId: c.machineIds.get(s.machine), setupMinutes: s.machineTime.setup, runMinutes: s.machineTime.run });
    }
    let oi = 0;
    for (const o of s.outputs ?? []) {
      await recordOutput(op, job.id, { clientRequestId: id(`output:${si}:${oi++}`), jobStageId: st.id, goodQty: o.good ?? 0, scrapQty: o.scrap ?? 0, ...(o.reason ? { reason: o.reason } : {}), ...(o.notes ? { notes: o.notes } : {}) });
    }
    let ii = 0;
    for (const insp of s.inspections ?? []) {
      const plan = insp.plan ? c.inspectionPlans.get(insp.plan)! : undefined;
      const { inspection } = (await recordInspection(qa, job.id, {
        clientRequestId: id(`inspection:${si}:${ii}`), jobStageId: st.id, inspectedQty: insp.inspected, rejectedQty: insp.rejected ?? 0,
        ...(insp.reason ? { rejectReason: insp.reason } : {}), notes: insp.notes,
        ...(plan ? { inspectionPlanId: plan.planId, measurements: Object.entries(insp.measurements ?? {}).map(([name, value]) => ({ characteristicId: plan.characteristics.get(name)!, measuredValue: value })) } : {}),
      })) as unknown as { inspection: { id: string } };
      let di = 0;
      for (const d of insp.dispositions ?? []) await recordDisposition(pm, job.id, inspection.id, { clientRequestId: id(`disposition:${si}:${ii}:${di++}`), kind: d.kind, qty: d.qty, reason: d.reason });
      if (insp.corrective) {
        await createCorrectiveAction(pm, job.id, { qualityRecordId: inspection.id, description: insp.corrective.description, assignedToUserId: assignee[insp.corrective.assignTo], dueDate: day(insp.corrective.dueInDays) });
        bump(c.report, "corrective actions", true);
        if (insp.corrective.finalStatus) {
          const ca = await prisma.correctiveAction.findFirstOrThrow({ where: { orgId, jobId: job.id, qualityRecordId: inspection.id } });
          await updateCorrectiveAction(pm, job.id, ca.id, { status: insp.corrective.finalStatus, ...(insp.corrective.resolution ? { resolutionNotes: insp.corrective.resolution } : {}) });
        }
      }
      ii++;
    }
    if (s.complete !== false && j.terminal === "completed") {
      if (si === (j.stages ?? []).length - 1) {
        for (const r of j.returns ?? []) await returnJobMaterial(c, wh, job.id, id, r);
      }
      await transitionStage(sup, job.id, st.id, { action: "complete" });
    }
  }

  if (j.terminal === "on_hold") await transitionJob(pm, job.id, { status: "on_hold", reason: j.holdReason });
  if (j.terminal === "completed") await completeJob(pm, job.id);

  let fi = 0;
  for (const f of j.fg ?? []) {
    await receiveFinishedGoods(pm, job.id, {
      clientRequestId: id(`fg:${fi++}`), warehouseId: c.warehouseIds.get(f.warehouse), quantity: f.qty, disposition: f.disposition ?? "available", occurredAt: at(-f.daysAgo), qualityNotes: f.notes,
    });
  }
  c.log(`job ${job.jobNumber} (${j.key}: ${j.sku}, ${j.terminal})`);
  return job.id;
}

async function returnJobMaterial(c: ExtendedCtx, session: AuthenticatedSession, jobId: string, id: (k: string) => string, r: { sku: string; warehouse: string; qty: number; reason: string }): Promise<void> {
  const orgId = session.orgId;
  const itemId = c.itemIds.get(r.sku)!;
  const consumption = await prisma.lotConsumption.findFirst({ where: { orgId, jobId, type: "consumption", lot: { itemId } }, orderBy: { createdAt: "desc" } });
  await returnMaterialFromJob(c.sessions.operator!, jobId, {
    clientRequestId: id(`return:${r.sku}`), materialItemId: itemId, warehouseId: c.warehouseIds.get(r.warehouse), quantity: r.qty, reason: r.reason,
    ...(consumption ? { lotReturns: [{ lotId: consumption.lotId, quantity: r.qty, disposition: "good" }] } : {}),
  });
  bump(c.report, "material returns", true);
}

// ---------------------------------------------------------------------------
// Orchestration.
// ---------------------------------------------------------------------------
export async function seedExtendedScenarios(c: ExtendedCtx): Promise<void> {
  await ensureExtendedSalesOrders(c);

  const jobIds = new Map<string, string>();
  for (const j of EXTENDED_JOBS) {
    jobIds.set(j.key, await runJob(c, j));
    // Regrind from F1's rejects becomes a lot the next job (M1) consumes.
    if (j.key === "F1") await regrindFromF1(c, jobIds.get("F1")!);
  }

  await finishedGoodsMovements(c, jobIds);
  await dispatches(c);
  await stockAdjustments(c);
  await b1CorrectiveAction(c);
  await costAdjustments(c, jobIds);
  await machineAndMouldEvents(c);
}

async function regrindFromF1(c: ExtendedCtx, jobId: string): Promise<void> {
  const requestId = demoUuid("ext:regrind:F1");
  const done = await prisma.stockMovement.findFirst({ where: { orgId: jobId ? c.sessions.owner!.orgId : "", clientRequestId: requestId } });
  if (done) { bump(c.report, "regrind lots", false); return; }
  await createRegrindLot(c.sessions.warehouse!, {
    clientRequestId: requestId, sourceJobId: jobId, itemId: c.itemIds.get("RM-HDPE-VIRGIN"), warehouseId: c.warehouseIds.get("Regrind and Recycled Materials Store"),
    quantity: 13.9, unitCost: 0.60, currency: "USD", notes: "HDPE scrap and leak-test rejects from the CleanBright run (SO10), ground and returned to the regrind store.",
    occurredAt: at(-8),
  });
  bump(c.report, "regrind lots", true);
  c.log("regrind lot from Job F1 (13.9 kg HDPE)");
}

async function finishedGoodsMovements(c: ExtendedCtx, jobIds: Map<string, string>): Promise<void> {
  const wh = c.sessions.warehouse!, orgId = wh.orgId;

  // F2 stock: 3,500 forwarded to the Bulawayo depot (cross-branch warehouse transfer).
  const f2 = await prisma.finishedGoodsBatch.findFirst({ where: { orgId, jobId: jobIds.get("F2")!, transferredFromBatchId: null }, orderBy: { producedAt: "asc" } });
  if (f2) {
    const done = await prisma.stockMovement.findFirst({ where: { orgId, clientRequestId: demoUuid("ext:transfer:f2-bulawayo") } });
    if (done) bump(c.report, "finished-goods transfers", false);
    else {
      await transferBatch(wh, f2.id, { clientRequestId: demoUuid("ext:transfer:f2-bulawayo"), destinationWarehouseId: c.warehouseIds.get("Bulawayo Finished Goods Store"), quantity: 3500, notes: "Stocking the Bulawayo depot ahead of Matabeleland orders." });
      bump(c.report, "finished-goods transfers", true);
      c.log("transferred 3,500 1L HDPE chemical bottles Harare -> Bulawayo depot");
    }
  }

  // K1 stock: a recount at the warehouse finds 15 bottles damaged by forklift handling.
  const k1 = await prisma.finishedGoodsBatch.findFirst({ where: { orgId, jobId: jobIds.get("K1")!, transferredFromBatchId: null } });
  if (k1) {
    const key = demoUuid("ext:adjust:k1");
    const done = await prisma.stockMovement.findFirst({ where: { orgId, clientRequestId: key } });
    if (done) bump(c.report, "finished-goods adjustments", false);
    else {
      await adjustBatch(wh, k1.id, { clientRequestId: key, quantity: -15, reason: "Pallet recount: 15 bottles damaged by forklift handling, written off." });
      bump(c.report, "finished-goods adjustments", true);
    }
  }
}

async function dispatches(c: ExtendedCtx): Promise<void> {
  const sales = c.sessions.sales!, depot = c.sessions.depot!;
  const hareFg = c.warehouseIds.get("Finished Goods Warehouse")!;
  const bulFg = c.warehouseIds.get("Bulawayo Finished Goods Store")!;
  const so = (k: string) => c.soLines.get(k)!;

  // SO8 (Nyanga): 2,500 of the 3,000 released so far are on the road -- dispatched, delivery not yet confirmed.
  await dispatchAndDeliver(sales, c.report, c.log, {
    key: "ext:dispatch:so8:1", orderId: so("so8-nyanga-500").orderId, lineId: so("so8-nyanga-500").lineId, warehouseId: hareFg, quantity: 2500,
    dispatchedDaysAgo: 1, carrier: "Third-party courier (Swift Logistics)", tracking: "SWIFT-90417", notes: "Part-shipment to Nyanga Springs Water while the run continues.", label: "SO8 1/n (2,500 units, in transit to Nyanga)",
  });
  // SO10 (CleanBright): two deliveries so far, 3,000 still outstanding (partially delivered).
  await dispatchAndDeliver(sales, c.report, c.log, {
    key: "ext:dispatch:so10:1", orderId: so("so10-cleanbright-1lc").orderId, lineId: so("so10-cleanbright-1lc").lineId, warehouseId: hareFg, quantity: 3000,
    dispatchedDaysAgo: 7, deliveredDaysAgo: 6, carrier: "Mavuno own fleet", tracking: "MVN-TRK-0003", notes: "First shipment to CleanBright Chemicals.",
    receivedBy: "CleanBright Receiving Bay (Msasa)", deliveryNotes: "Received in good order.", label: "SO10 1/2 (3,000 units delivered)",
  });
  await dispatchAndDeliver(sales, c.report, c.log, {
    key: "ext:dispatch:so10:2", orderId: so("so10-cleanbright-1lc").orderId, lineId: so("so10-cleanbright-1lc").lineId, warehouseId: hareFg, quantity: 2000,
    dispatchedDaysAgo: 4, deliveredDaysAgo: 3, carrier: "Mavuno own fleet", tracking: "MVN-TRK-0004", notes: "Second shipment to CleanBright Chemicals; balance follows after the leak-test retest.",
    receivedBy: "CleanBright Receiving Bay (Msasa)", deliveryNotes: "Received. Customer notes 3,000 units still outstanding.", label: "SO10 2/2 (2,000 units delivered; 3,000 outstanding)",
  });
  // SO11 (Bulawayo-branch order): dispatched from the Bulawayo depot by the depot storekeeper, whose access is limited to that branch.
  await dispatchAndDeliver(depot, c.report, c.log, {
    key: "ext:dispatch:so11:1", orderId: so("so11-matabele-1lc").orderId, lineId: so("so11-matabele-1lc").lineId, warehouseId: bulFg, quantity: 3000,
    dispatchedDaysAgo: 3, deliveredDaysAgo: 2, carrier: "Matabeleland Express Freight", tracking: "MEF-33018", notes: "Shipment from the Bulawayo depot to Matabeleland Industrial Chemicals.",
    receivedBy: "Matabeleland Industrial Chemicals, Belmont stores", deliveryNotes: "Full quantity received.", label: "SO11 (3,000 units, Bulawayo depot -> Matabeleland Industrial Chemicals)",
  });
}

interface AdjSpec { key: string; sku: string; warehouse: string; qty: number; daysAgo: number; reason: string; unitCost?: number }
const STOCK_ADJUSTMENTS: AdjSpec[] = [
  { key: "mb-white-spill", sku: "RM-MB-WHITE", warehouse: "Raw Materials Warehouse", qty: -3.5, daysAgo: 15, reason: "Cycle count variance: a split bag of white masterbatch spilled during transfer to the hopper loader." },
  { key: "trays-recount", sku: "CS-TRAY-STD", warehouse: "Raw Materials Warehouse", qty: 40, daysAgo: 12, reason: "Recount found 40 shipping trays shelved in the wrong bay; added back to stock.", unitCost: 0.65 },
  { key: "cartons-consumed-1", sku: "CS-CARTON-BOTTLE", warehouse: "Raw Materials Warehouse", qty: -900, daysAgo: 10, reason: "Consumed: bottle packing for dispatches, week 44 (cartons issued to the packing line)." },
  { key: "cartons-consumed-2", sku: "CS-CARTON-BOTTLE", warehouse: "Raw Materials Warehouse", qty: -740, daysAgo: 4, reason: "Consumed: bottle packing for dispatches, week 45 (cartons issued to the packing line)." },
  { key: "wrap-consumed-1", sku: "CS-STRETCHWRAP", warehouse: "Raw Materials Warehouse", qty: -38, daysAgo: 14, reason: "Consumed: pallet wrapping for outbound dispatches, weeks 42-43." },
  { key: "wrap-consumed-2", sku: "CS-STRETCHWRAP", warehouse: "Raw Materials Warehouse", qty: -37, daysAgo: 5, reason: "Consumed: pallet wrapping for outbound dispatches, weeks 44-45." },
  { key: "pins-maintenance", sku: "SP-EJECTOR-PIN", warehouse: "Raw Materials Warehouse", qty: -6, daysAgo: 9, reason: "Issued to maintenance: ejector pin replacement on closure mould MLD-CAP-28 (cavity 7)." },
  { key: "labels-used", sku: "CS-LABEL-ROLL", warehouse: "Raw Materials Warehouse", qty: -12, daysAgo: 6, reason: "Consumed: pallet identification labels, weeks 44-45." },
];

async function stockAdjustments(c: ExtendedCtx): Promise<void> {
  const wh = c.sessions.warehouse!;
  for (const a of STOCK_ADJUSTMENTS) {
    const requestId = demoUuid(`ext:adjust:${a.key}`);
    const done = await prisma.stockMovement.findFirst({ where: { orgId: wh.orgId, clientRequestId: requestId } });
    if (done) { bump(c.report, "stock adjustments", false); continue; }
    await adjustStock(wh, {
      clientRequestId: requestId, warehouseId: c.warehouseIds.get(a.warehouse), itemId: c.itemIds.get(a.sku), quantity: a.qty, reason: a.reason, occurredAt: at(-a.daysAgo),
      ...(a.qty > 0 ? { unitCost: a.unitCost, currency: "USD" } : {}),
    });
    bump(c.report, "stock adjustments", true);
  }
}

/** The base seed's Job B1 (cavity 7 producing undersized closures) gets the corrective action a real plant would raise. */
async function b1CorrectiveAction(c: ExtendedCtx): Promise<void> {
  const pm = c.sessions.production!, orgId = pm.orgId;
  const job = await prisma.productionJob.findFirst({ where: { orgId, productItemId: c.itemIds.get("FG-PP-CAP-28"), plannedQty: 50000 } });
  if (!job) return;
  if (await prisma.correctiveAction.findFirst({ where: { orgId, jobId: job.id } })) { bump(c.report, "corrective actions", false); return; }
  const insp = await prisma.qualityRecord.findFirst({ where: { orgId, jobId: job.id }, orderBy: { recordedAt: "asc" } });
  await createCorrectiveAction(pm, job.id, {
    ...(insp ? { qualityRecordId: insp.id } : {}), description: "Cavity 7 on MLD-CAP-28 is producing undersized closures: pull the mould, inspect and polish the cavity and replace worn ejector pins.",
    assignedToUserId: c.sessions.supervisor!.userId, dueDate: day(3),
  });
  bump(c.report, "corrective actions", true);
}

async function costAdjustments(c: ExtendedCtx, jobIds: Map<string, string>): Promise<void> {
  const fin = c.sessions.finance!, orgId = fin.orgId;
  const list: { key: string; job: string; component: "material" | "labour"; amount: number; reason: string }[] = [
    { key: "f1-labour-overtime", job: "F1", component: "labour", amount: 42.5, reason: "Night-shift overtime premium for the CleanBright run not captured on the original labour entries." },
    { key: "f1-material-credit", job: "F1", component: "material", amount: -18.2, reason: "Supplier credit note for the rejected portion of the HDPE delivery used on this job." },
    { key: "d1-labour-setup", job: "D1", component: "labour", amount: 15, reason: "Additional mould changeover labour booked after the cooling circuit flush." },
  ];
  for (const a of list) {
    const requestId = demoUuid(`ext:costadj:${a.key}`);
    const done = await prisma.jobCostAdjustment.findFirst({ where: { orgId, clientRequestId: requestId } });
    if (done) { bump(c.report, "cost adjustments", false); continue; }
    await recordCostAdjustment(fin, jobIds.get(a.job)!, { clientRequestId: requestId, currency: "USD", component: a.component, amount: a.amount, reason: a.reason });
    bump(c.report, "cost adjustments", true);
  }
}

/** Last on purpose: marking a machine down or a mould in maintenance would (rightly) block the jobs above if done first. */
async function machineAndMouldEvents(c: ExtendedCtx): Promise<void> {
  const pm = c.sessions.production!, orgId = pm.orgId;
  const machine = (code: string) => c.machineIds.get(code)!;
  const mould = (code: string) => c.mouldIds.get(code)!;

  // Completed preventive maintenance and a closed changeover stop (history).
  for (const m of [
    { code: "INJ-02", note: "Quarterly preventive maintenance: hydraulic oil and filter change, barrel temperature calibration.", daysAgo: 20 },
    { code: "ISBM-01", note: "Preventive maintenance: blow-pin and stretch-rod inspection, air filter replacement.", daysAgo: 11 },
  ]) {
    if (await prisma.machineMaintenanceRecord.findFirst({ where: { orgId, machineId: machine(m.code), notes: m.note } })) { bump(c.report, "machine maintenance records", false); continue; }
    await scheduleMaintenance(pm, machine(m.code), { type: "scheduled", scheduledAt: at(-m.daysAgo), notes: m.note });
    const rec = await prisma.machineMaintenanceRecord.findFirstOrThrow({ where: { orgId, machineId: machine(m.code), notes: m.note } });
    await completeMaintenance(pm, machine(m.code), rec.id, { notes: "Completed in full; machine returned to service." });
    bump(c.report, "machine maintenance records", true);
  }
  // Upcoming scheduled maintenance.
  const upcoming = "Scheduled preventive maintenance: screw and barrel wear check, heater band thermocouple replacement.";
  if (!(await prisma.machineMaintenanceRecord.findFirst({ where: { orgId, machineId: machine("EBM-01"), notes: upcoming } }))) {
    await scheduleMaintenance(pm, machine("EBM-01"), { type: "scheduled", scheduledAt: at(5), notes: upcoming });
    bump(c.report, "machine maintenance records", true);
  }

  // Downtime: one closed changeover, one closed no-material stop, and a live breakdown on INJ-01.
  for (const d of [
    { code: "ISBM-01", category: "changeover" as const, reason: "Mould changeover from 1.5L to 500ml bottle mould.", close: "Changeover complete; first-off approved." },
    { code: "INJ-02", category: "no_material" as const, reason: "Waiting for PP resin to be released from the raw materials store.", close: "Resin issued; production resumed." },
  ]) {
    if (await prisma.machineDowntimeRecord.findFirst({ where: { orgId, machineId: machine(d.code), reason: d.reason } })) { bump(c.report, "machine downtime records", false); continue; }
    await openDowntime(pm, machine(d.code), { category: d.category, reason: d.reason });
    const rec = await prisma.machineDowntimeRecord.findFirstOrThrow({ where: { orgId, machineId: machine(d.code), reason: d.reason } });
    await closeDowntime(pm, machine(d.code), rec.id, { notes: d.close });
    bump(c.report, "machine downtime records", true);
  }
  const breakdown = "Clamp hydraulic leak on INJ-01: seal kit on order from Industrial Spares Zimbabwe.";
  if (!(await prisma.machineDowntimeRecord.findFirst({ where: { orgId, machineId: machine("INJ-01"), reason: breakdown } }))) {
    await openDowntime(pm, machine("INJ-01"), { category: "breakdown", reason: breakdown });
    bump(c.report, "machine downtime records", true);
    c.log("INJ-01 breakdown opened (live)");
  }

  // Mould maintenance: cavity 7 repair on MLD-CAP-28 (done), and MLD-CAP-FLIP currently out for cleaning (open, explains the on-hold job H1).
  const cap28 = "Cavity 7 repair: polish the cavity, replace worn ejector pins, verify closure weight on first-off.";
  if (!(await prisma.mouldMaintenanceRecord.findFirst({ where: { orgId, mouldId: mould("MLD-CAP-28"), notes: cap28 } }))) {
    await scheduleMouldMaintenance(pm, mould("MLD-CAP-28"), { scheduledAt: at(-9), notes: cap28 });
    const rec = await prisma.mouldMaintenanceRecord.findFirstOrThrow({ where: { orgId, mouldId: mould("MLD-CAP-28"), notes: cap28 } });
    await completeMouldMaintenance(pm, mould("MLD-CAP-28"), rec.id, { notes: "Cavity 7 polished and pins replaced; closure weight back at 1.80 g on first-off." });
    bump(c.report, "mould maintenance records", true);
  } else bump(c.report, "mould maintenance records", false);
  const flip = "Cavity cleaning and polishing before the Savanna flip-top run.";
  if (!(await prisma.mouldMaintenanceRecord.findFirst({ where: { orgId, mouldId: mould("MLD-CAP-FLIP"), notes: flip } }))) {
    await scheduleMouldMaintenance(pm, mould("MLD-CAP-FLIP"), { scheduledAt: at(0), notes: flip });
    bump(c.report, "mould maintenance records", true);
    c.log("MLD-CAP-FLIP placed in maintenance (live)");
  }
}

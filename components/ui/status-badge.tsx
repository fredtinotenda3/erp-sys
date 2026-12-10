import * as React from "react";
import {
  Ban,
  CircleCheck,
  CircleDashed,
  CirclePlay,
  Clock,
  CircleX,
  Lock,
  Pause,
  Send,
  ShieldCheck,
  TriangleAlert,
  Truck,
  type LucideIcon,
} from "lucide-react";

import { Badge } from "./badge";
import { humanize } from "@/lib/format";

type Variant = "status-neutral" | "status-info" | "status-warning" | "status-danger" | "status-success";

// One fixed semantic palette for every status concept (UX spec §10.2), always
// paired with an icon so colour is never the only signal.
const JOB: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  planned: { variant: "status-neutral", icon: CircleDashed, label: "Planned" },
  released: { variant: "status-info", icon: Send, label: "Released" },
  in_progress: { variant: "status-info", icon: CirclePlay, label: "In progress" },
  on_hold: { variant: "status-warning", icon: Pause, label: "On hold" },
  completed: { variant: "status-success", icon: CircleCheck, label: "Completed" },
  closed: { variant: "status-success", icon: Lock, label: "Closed" },
  cancelled: { variant: "status-danger", icon: Ban, label: "Cancelled" },
};

export function JobStatusBadge({ status }: { status: string }) {
  const s = JOB[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

export function OverdueBadge() {
  return (
    <Badge variant="status-danger" title="Planned end date has passed and the job is not completed">
      <TriangleAlert aria-hidden="true" />
      Overdue
    </Badge>
  );
}

const STOCK: Record<"shortage" | "low" | "ok", { variant: Variant; icon: LucideIcon; label: string }> = {
  shortage: { variant: "status-danger", icon: TriangleAlert, label: "Shortage" },
  low: { variant: "status-warning", icon: TriangleAlert, label: "Low" },
  ok: { variant: "status-success", icon: CircleCheck, label: "OK" },
};

export function StockStatusBadge({ status }: { status: "shortage" | "low" | "ok" }) {
  const s = STOCK[status];
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

export function ActiveBadge({ active }: { active: boolean }) {
  return active ? (
    <Badge variant="status-success">
      <CircleCheck aria-hidden="true" />
      Active
    </Badge>
  ) : (
    <Badge variant="status-neutral">
      <CircleX aria-hidden="true" />
      Inactive
    </Badge>
  );
}

const ORDER: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  confirmed: { variant: "status-info", icon: CircleCheck, label: "Confirmed" },
  in_production: { variant: "status-info", icon: CirclePlay, label: "In production" },
  partially_delivered: { variant: "status-warning", icon: Pause, label: "Partially delivered" },
  delivered: { variant: "status-success", icon: CircleCheck, label: "Delivered" },
  closed: { variant: "status-success", icon: Lock, label: "Closed" },
  cancelled: { variant: "status-danger", icon: Ban, label: "Cancelled" },
};

export function OrderStatusBadge({ status }: { status: string }) {
  const s = ORDER[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

const PURCHASE_ORDER: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  confirmed: { variant: "status-info", icon: CircleCheck, label: "Confirmed" },
  partially_received: { variant: "status-warning", icon: Pause, label: "Partially received" },
  received: { variant: "status-success", icon: CircleCheck, label: "Received" },
  closed: { variant: "status-success", icon: Lock, label: "Closed" },
  cancelled: { variant: "status-danger", icon: Ban, label: "Cancelled" },
};

export function PurchaseOrderStatusBadge({ status }: { status: string }) {
  const s = PURCHASE_ORDER[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

const LOT: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  active: { variant: "status-success", icon: CircleCheck, label: "Active" },
  quarantined: { variant: "status-warning", icon: Ban, label: "Quarantined" },
  expired: { variant: "status-danger", icon: TriangleAlert, label: "Expired" },
};

export function LotStatusBadge({ status }: { status: string }) {
  const s = LOT[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

// Finished-goods batches use a 3-way disposition (no "expired" -- a finished
// batch isn't aged the way a received material lot is; see
// finished-goods-service.ts's statusSchema). "rejected" is deliberately
// terminal-looking (danger, not warning) since transferBatch refuses to move
// a rejected batch.
const FG_BATCH: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  active: { variant: "status-success", icon: CircleCheck, label: "Active" },
  quarantined: { variant: "status-warning", icon: Ban, label: "Quarantined" },
  rejected: { variant: "status-danger", icon: CircleX, label: "Rejected" },
};

export function FgBatchStatusBadge({ status }: { status: string }) {
  const s = FG_BATCH[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

// Dispatch (Milestone 3): "dispatched" is informational, not a problem state
// (goods have correctly left the warehouse and are in transit) -- info, not
// warning, matching JOB's own "released"/"in_progress" treatment rather
// than FG_BATCH's "quarantined" one.
const DISPATCH: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  dispatched: { variant: "status-info", icon: Truck, label: "Dispatched" },
  delivered: { variant: "status-success", icon: CircleCheck, label: "Delivered" },
};

export function DispatchStatusBadge({ status }: { status: string }) {
  const s = DISPATCH[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

// Machine status: "down" and "maintenance" are both treated as warning (not
// error) since they are normal, expected operational states with a defined
// recovery path (close downtime / complete maintenance), not failures of the
// system itself. "retired" is neutral, matching how other terminal/inactive
// states (e.g. a deactivated item) are rendered elsewhere in this file.
const MACHINE: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  available: { variant: "status-success", icon: CircleCheck, label: "Available" },
  in_use: { variant: "status-info", icon: CircleDashed, label: "In use" },
  down: { variant: "status-warning", icon: CircleDashed, label: "Down" },
  maintenance: { variant: "status-warning", icon: CircleDashed, label: "Maintenance" },
  retired: { variant: "status-neutral", icon: CircleDashed, label: "Retired" },
};

export function MachineStatusBadge({ status }: { status: string }) {
  const s = MACHINE[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

const CORRECTIVE_ACTION: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  open: { variant: "status-warning", icon: TriangleAlert, label: "Open" },
  in_progress: { variant: "status-info", icon: CirclePlay, label: "In progress" },
  completed: { variant: "status-success", icon: CircleCheck, label: "Completed" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
};

export function CorrectiveActionStatusBadge({ status }: { status: string }) {
  const s = CORRECTIVE_ACTION[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

// Mould status (Milestone 6): same four states and the same semantic
// reasoning as MACHINE above ("maintenance"/"retired" are expected
// operational states, not failures -- there is no "down" state for a mould
// the way there is for a machine, since a mould doesn't break mid-run the
// way a machine can; a damaged mould goes straight to "maintenance").
const MOULD: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  available: { variant: "status-success", icon: CircleCheck, label: "Available" },
  in_use: { variant: "status-info", icon: CircleDashed, label: "In use" },
  maintenance: { variant: "status-warning", icon: CircleDashed, label: "Maintenance" },
  retired: { variant: "status-neutral", icon: CircleDashed, label: "Retired" },
};

export function MouldStatusBadge({ status }: { status: string }) {
  const s = MOULD[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

// Invoicing and AR. "issued" is the normal, expected state of a bill (info);
// "void" is a reversal (danger). Payment state is derived, never stored, and
// only shown for issued invoices.
const INVOICE: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  issued: { variant: "status-info", icon: Send, label: "Issued" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
};

export function InvoiceStatusBadge({ status }: { status: string }) {
  const s = INVOICE[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

const PAYMENT_STATE: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  unpaid: { variant: "status-neutral", icon: CircleDashed, label: "Unpaid" },
  partially_paid: { variant: "status-info", icon: CirclePlay, label: "Partially paid" },
  paid: { variant: "status-success", icon: CircleCheck, label: "Paid" },
};

export function PaymentStateBadge({ state }: { state: string }) {
  const s = PAYMENT_STATE[state] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(state) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

export function InvoiceOverdueBadge({ days }: { days: number }) {
  return (
    <Badge variant="status-danger" title="The due date has passed and the invoice is not fully paid">
      <TriangleAlert aria-hidden="true" />
      {days} day{days === 1 ? "" : "s"} overdue
    </Badge>
  );
}

const PAYMENT: Record<string, { variant: Variant; icon: LucideIcon; label: string }> = {
  recorded: { variant: "status-success", icon: CircleCheck, label: "Recorded" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
};

export function PaymentStatusBadge({ status }: { status: string }) {
  const s = PAYMENT[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
  const Icon = s.icon;
  return (
    <Badge variant={s.variant}>
      <Icon aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

function makeBadge(map: Record<string, { variant: Variant; icon: LucideIcon; label: string }>) {
  return function StatusBadge({ status }: { status: string }) {
    const s = map[status] ?? { variant: "status-neutral" as Variant, icon: CircleDashed, label: humanize(status) };
    const Icon = s.icon;
    return (
      <Badge variant={s.variant}>
        <Icon aria-hidden="true" />
        {s.label}
      </Badge>
    );
  };
}

export const CreditNoteStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  issued: { variant: "status-success", icon: CircleCheck, label: "Issued" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

export const StocktakeStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  counting: { variant: "status-info", icon: CirclePlay, label: "Counting" },
  posted: { variant: "status-success", icon: Lock, label: "Posted" },
  cancelled: { variant: "status-danger", icon: Ban, label: "Cancelled" },
});

export const ApprovalStatusBadge = makeBadge({
  pending: { variant: "status-warning", icon: Pause, label: "Pending" },
  approved: { variant: "status-success", icon: CircleCheck, label: "Approved" },
  rejected: { variant: "status-danger", icon: CircleX, label: "Rejected" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});

export const ReservationStatusBadge = makeBadge({
  active: { variant: "status-info", icon: Lock, label: "Active" },
  released: { variant: "status-neutral", icon: CircleDashed, label: "Released" },
});

export const RefundStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  recorded: { variant: "status-success", icon: CircleCheck, label: "Recorded" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

// Accounts payable (migration 20261212090000).
export const BillStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  posted: { variant: "status-info", icon: CircleCheck, label: "Posted" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

export const DebitNoteStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  issued: { variant: "status-info", icon: CircleCheck, label: "Issued" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

export const SupplierPaymentStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  recorded: { variant: "status-success", icon: CircleCheck, label: "Recorded" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

// Bank and cash (migration 20261213090000).
export const BankEntryStatusBadge = makeBadge({
  posted: { variant: "status-success", icon: CircleCheck, label: "Posted" },
  void: { variant: "status-danger", icon: Ban, label: "Void" },
});

export const StatementLineStatusBadge = makeBadge({
  unmatched: { variant: "status-warning", icon: CircleDashed, label: "Unmatched" },
  matched: { variant: "status-success", icon: CircleCheck, label: "Matched" },
  excluded: { variant: "status-neutral", icon: Ban, label: "Excluded" },
});

// Purchase requisitions (migration 20261213100000).
export const RequisitionStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  submitted: { variant: "status-info", icon: Send, label: "Awaiting approval" },
  approved: { variant: "status-success", icon: CircleCheck, label: "Approved" },
  rejected: { variant: "status-danger", icon: CircleX, label: "Rejected" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});

// Supplier management (migration 20261213110000).
export const SupplierQualificationBadge = makeBadge({
  unassessed: { variant: "status-neutral", icon: CircleDashed, label: "Not assessed" },
  approved: { variant: "status-success", icon: CircleCheck, label: "Approved" },
  conditional: { variant: "status-warning", icon: TriangleAlert, label: "Conditional" },
  blocked: { variant: "status-danger", icon: Ban, label: "Blocked" },
});

// Fixed assets and budgets (migrations 20261213120000, 20261213130000).
export const AssetStatusBadge = makeBadge({
  active: { variant: "status-success", icon: CirclePlay, label: "In use" },
  disposed: { variant: "status-neutral", icon: Ban, label: "Disposed" },
});
export const BudgetStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  approved: { variant: "status-success", icon: Lock, label: "Approved" },
  superseded: { variant: "status-neutral", icon: Ban, label: "Superseded" },
});

// Payment runs, scheduling, maintenance, quality management (Phase C migrations 20261214*).
export const PaymentRunStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  approved: { variant: "status-info", icon: ShieldCheck, label: "Approved" },
  executed: { variant: "status-success", icon: CircleCheck, label: "Executed" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});
export const ScheduleStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  published: { variant: "status-success", icon: CircleCheck, label: "Published" },
  superseded: { variant: "status-neutral", icon: Ban, label: "Superseded" },
});
export const RoutingStatusBadge = makeBadge({
  draft: { variant: "status-neutral", icon: CircleDashed, label: "Draft" },
  active: { variant: "status-success", icon: CirclePlay, label: "Active" },
  archived: { variant: "status-neutral", icon: Ban, label: "Archived" },
});
export const MaintenanceWorkOrderStatusBadge = makeBadge({
  open: { variant: "status-warning", icon: CircleDashed, label: "Open" },
  scheduled: { variant: "status-info", icon: Clock, label: "Scheduled" },
  in_progress: { variant: "status-info", icon: CirclePlay, label: "In progress" },
  completed: { variant: "status-success", icon: CircleCheck, label: "Completed" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});
export const MaintenancePlanStateBadge = makeBadge({
  ok: { variant: "status-success", icon: CircleCheck, label: "OK" },
  due_soon: { variant: "status-warning", icon: Clock, label: "Due soon" },
  overdue: { variant: "status-danger", icon: TriangleAlert, label: "Overdue" },
  inactive: { variant: "status-neutral", icon: Ban, label: "Inactive" },
});
export const NcrStatusBadge = makeBadge({
  open: { variant: "status-warning", icon: CircleDashed, label: "Open" },
  investigating: { variant: "status-info", icon: Clock, label: "Investigating" },
  dispositioned: { variant: "status-info", icon: ShieldCheck, label: "Dispositioned" },
  closed: { variant: "status-success", icon: CircleCheck, label: "Closed" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});
export const SeverityBadge = makeBadge({
  minor: { variant: "status-neutral", icon: CircleDashed, label: "Minor" },
  major: { variant: "status-warning", icon: TriangleAlert, label: "Major" },
  critical: { variant: "status-danger", icon: TriangleAlert, label: "Critical" },
});
export const CapaStatusBadge = makeBadge({
  open: { variant: "status-warning", icon: CircleDashed, label: "Open" },
  implemented: { variant: "status-info", icon: Clock, label: "Awaiting verification" },
  verified: { variant: "status-success", icon: CircleCheck, label: "Verified" },
  cancelled: { variant: "status-neutral", icon: Ban, label: "Cancelled" },
});
export const CalibrationStateBadge = makeBadge({
  ok: { variant: "status-success", icon: CircleCheck, label: "Calibrated" },
  due_soon: { variant: "status-warning", icon: Clock, label: "Due soon" },
  overdue: { variant: "status-danger", icon: TriangleAlert, label: "Overdue" },
  never_calibrated: { variant: "status-danger", icon: TriangleAlert, label: "Never calibrated" },
  out_of_service: { variant: "status-danger", icon: Ban, label: "Out of service" },
  retired: { variant: "status-neutral", icon: Ban, label: "Retired" },
});
export const InspectionResultBadge = makeBadge({
  pass: { variant: "status-success", icon: CircleCheck, label: "Pass" },
  fail: { variant: "status-danger", icon: TriangleAlert, label: "Fail" },
});

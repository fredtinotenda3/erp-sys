// Shapes of the receivables API views (src/server/modules/receivables/*), for pages and forms.
// Money is always a decimal string plus a currency code; nothing here is ever summed across currencies.

export interface InvoiceLineView {
  id: string;
  lineNo: number;
  salesOrderLineId: string;
  itemId: string;
  sku: string;
  description: string;
  quantity: string;
  uom: string;
  unitPrice: string;
  grossAmount: string;
  discountPercent: string;
  discountAmount: string;
  netAmount: string;
  /** null = no tax rate on this line. */
  taxRateId: string | null;
  taxCode: string | null;
  taxPercent: string;
  taxAmount: string;
  lineTotal: string;
}

export interface TaxSummaryRow {
  taxCode: string | null;
  taxPercent: string;
  taxableAmount: string;
  taxAmount: string;
}

export interface InvoiceView {
  id: string;
  invoiceNumber: string | null;
  status: "draft" | "issued" | "void";
  branchId: string;
  customer: { id: string; name: string };
  salesOrder: { id: string; orderNumber: string };
  currency: string;
  issueDate: string | null;
  dueDate: string | null;
  customerReference: string | null;
  notes: string | null;
  lines: InvoiceLineView[];
  subtotal: string;
  discountTotal: string;
  netTotal: string;
  taxTotal: string;
  taxSummary: TaxSummaryRow[];
  total: string;
  /** Issued credit notes; null unless issued. */
  credited: string | null;
  /** Owed TO the customer after credits exceed what was left; null unless issued. */
  creditBalance: string | null;
  creditNotes: { id: string; creditNoteNumber: string | null; status: "draft" | "issued" | "void"; issueDate: string | null; total: string }[];
  /** null unless issued. */
  paid: string | null;
  outstanding: string | null;
  paymentState: "unpaid" | "partially_paid" | "paid" | null;
  overdue: boolean;
  daysOverdue: number;
  /** Only present for callers holding payment:read. */
  payments?: { allocationId: string; paymentId: string; paymentNumber: string; receivedOn: string; method: string; amount: string; counts: boolean }[];
  issuedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  createdAt: string;
}

export interface InvoicePage {
  total: number;
  rows: InvoiceView[];
}

export interface InvoiceableLine {
  salesOrderLineId: string;
  lineNo: number;
  itemId: string;
  sku: string;
  description: string;
  uom: string;
  orderedQty: string;
  dispatchedQty: string;
  invoicedQty: string;
  billableQty: string;
  unitPrice: string;
}

export interface Invoiceable {
  salesOrder: { id: string; orderNumber: string; status: string; customer: { id: string; name: string } };
  currency: string;
  billable: boolean;
  lines: InvoiceableLine[];
}

export interface PaymentView {
  id: string;
  paymentNumber: string;
  status: "recorded" | "void";
  branchId: string;
  customer: { id: string; name: string };
  receivedOn: string;
  amount: string;
  currency: string;
  method: string;
  reference: string | null;
  notes: string | null;
  allocated: string;
  unallocated: string;
  /** Only present for callers holding invoice:read. */
  allocations?: { id: string; invoiceId: string; invoiceNumber: string | null; amount: string; createdAt: string; counts: boolean }[];
  createdAt: string;
  voidedAt: string | null;
  voidReason: string | null;
}

export interface PaymentPage {
  total: number;
  rows: PaymentView[];
}

export type AgingBuckets = { current: string; d1_30: string; d31_60: string; d61_90: string; d90_plus: string };

export interface ArAgingReport {
  asOf: string;
  rows: {
    customer: { id: string; name: string };
    currency: string;
    buckets: AgingBuckets;
    outstanding: string;
    unapplied: string;
    netBalance: string;
    invoiceCount: number;
    oldestDueDate: string | null;
  }[];
  totalsByCurrency: { currency: string; buckets: AgingBuckets; outstanding: string; unapplied: string; netBalance: string }[];
}

export interface CustomerAccount {
  customer: { id: string; name: string };
  asOf: string;
  balances: {
    currency: string;
    outstanding: string;
    overdue: string;
    unapplied: string;
    netBalance: string;
    openInvoices: { id: string; invoiceNumber: string; branchId: string; issueDate: string; dueDate: string; total: string; paid: string; outstanding: string; daysOverdue: number }[];
    unappliedPayments: { id: string; paymentNumber: string; branchId: string; receivedOn: string; amount: string; unallocated: string }[];
  }[];
}

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bank_transfer: "Bank transfer",
  mobile_money: "Mobile money",
  card: "Card",
  cheque: "Cheque",
  other: "Other",
};

/** YYYY-MM-DD for today plus `days`, in UTC (the API's date convention). */
export function isoDateFromToday(days = 0): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days)).toISOString().slice(0, 10);
}

// Automatic posting: receivables and payables documents -> general-ledger journal entries.
//
// Called by each document service INSIDE the transaction that changes the document, so the ledger
// can never disagree with the sub-ledger: if the posting fails, the document change rolls back.
// Each (document, event) posts at most once (unique key on journal_entry), so retries and the
// backfill (postMissingJournals) are safe.
//
// Postings (all in the document's currency, amounts exactly as frozen on the document):
//   invoice issued         Dr Accounts receivable (total)       Cr Sales revenue (net), Cr Output tax (tax)
//   credit note issued     Dr Sales revenue (net), Dr Output tax Cr Accounts receivable (total)
//   customer payment       Dr Cash (method cash) / Bank (others) Cr Accounts receivable
//   customer refund        Dr Accounts receivable               Cr Cash / Bank
//   bill posted            Dr line account (net; default Purchases), Dr Input tax   Cr Accounts payable (total)
//                          (opening-balance bill: Dr Opening balance equity, Cr Accounts payable)
//   debit note issued      Dr Accounts payable                  Cr bill line's account (net), Cr Input tax
//   supplier payment       Dr Accounts payable                  Cr Cash / Bank
//   bank entry             receipt: Dr bank Cr counter account; payment: Dr counter Cr bank; transfer: Dr to-bank Cr from-bank
//   (Cash / Bank = the bank account the payment names, else the system Cash or Bank account by method)
// A void posts the exact reversal of the original entry, dated the day of the void. A document
// voided before it was ever posted (a draft) posts nothing. Credit applications move credit between
// two receivables of one customer and post nothing (the control account doesn't change).
import { Prisma } from "../../../generated/prisma/client";
import { ZERO } from "../receivables/ar-math";
import { ensureDefaultChart, type SystemKey } from "./chart";

export type PostableKind = "invoice" | "credit_note" | "customer_payment" | "customer_refund" | "supplier_invoice" | "debit_note" | "supplier_payment" | "bank_entry";
export const POSTABLE_KINDS: readonly PostableKind[] = ["invoice", "credit_note", "customer_payment", "customer_refund", "supplier_invoice", "debit_note", "supplier_payment", "bank_entry"];

export interface DocumentEvent {
  kind: PostableKind;
  id: string;
  event: "post" | "void";
}

interface DraftLine {
  accountId: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  memo?: string | null;
  costCentreId?: string | null;
}

interface DraftEntry {
  branchId: string | null;
  date: Date;
  currency: string;
  ref: string | null;
  memo: string;
  lines: DraftLine[];
}

const dr = (accountId: string, amount: Prisma.Decimal, memo?: string, costCentreId?: string | null): DraftLine => ({ accountId, debit: amount, credit: ZERO, memo, costCentreId: costCentreId ?? null });
const cr = (accountId: string, amount: Prisma.Decimal, memo?: string, costCentreId?: string | null): DraftLine => ({ accountId, debit: ZERO, credit: amount, memo, costCentreId: costCentreId ?? null });
/** Groups amounts by account and cost centre (key "account|costCentre"). */
const keyOf = (a: string, cc: string | null | undefined) => `${a}|${cc ?? ""}`;
const splitKey = (k: string) => { const [a, c] = k.split("|"); return { accountId: a!, costCentreId: c || null }; };
const sum = <T>(xs: T[], f: (x: T) => Prisma.Decimal) => xs.reduce((t, x) => t.add(f(x)), ZERO);
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const cashOrBank = (method: string): SystemKey => (method === "cash" ? "cash" : "bank");

/** The ledger account money moved through: the named bank account's, else the system Cash / Bank account by method. */
async function moneyAccount(tx: Prisma.TransactionClient, acct: Record<SystemKey, string>, bankAccountId: string | null, method: string): Promise<string> {
  if (bankAccountId) {
    const ba = await tx.bankAccount.findUnique({ where: { id: bankAccountId }, select: { ledgerAccountId: true } });
    if (ba) return ba.ledgerAccountId;
  }
  return acct[cashOrBank(method)];
}

/** Gap-free JE- numbering per organization, under a lock held to the end of the transaction. */
export async function nextEntryNumber(tx: Prisma.TransactionClient, orgId: string): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"journal_number:" + orgId}))`;
  const last = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(substring(entry_number from '^JE-([0-9]+)$')::int) AS n FROM journal_entry WHERE org_id = ${orgId}::uuid`;
  return `JE-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
}

/** The ORIGINAL ("post") entry a document would make, or null when it has nothing to post yet. */
async function buildPostEntry(tx: Prisma.TransactionClient, orgId: string, kind: PostableKind, id: string, acct: Record<SystemKey, string>): Promise<DraftEntry | null> {
  switch (kind) {
    case "invoice": {
      const inv = await tx.invoice.findFirst({ where: { orgId, id }, include: { lines: true, customer: { select: { name: true } } } });
      if (!inv || !inv.invoiceNumber || !inv.issueDate) return null;
      const net = sum(inv.lines, (l) => l.netAmount);
      const tax = sum(inv.lines, (l) => l.taxAmount);
      const total = sum(inv.lines, (l) => l.lineTotal);
      const opening = (inv as { isOpeningBalance?: boolean }).isOpeningBalance === true;
      return {
        branchId: inv.branchId, date: inv.issueDate, currency: inv.currency.trim(), ref: inv.invoiceNumber, memo: `Invoice ${inv.invoiceNumber} — ${inv.customer.name}`,
        lines: opening
          ? [dr(acct.accounts_receivable, total), cr(acct.opening_balance_equity, total, "Opening balance")]
          : [dr(acct.accounts_receivable, total), cr(acct.sales_revenue, net), cr(acct.tax_output, tax)],
      };
    }
    case "credit_note": {
      const cn = await tx.creditNote.findFirst({ where: { orgId, id }, include: { lines: true, customer: { select: { name: true } } } });
      if (!cn || !cn.creditNoteNumber || !cn.issueDate) return null;
      return {
        branchId: cn.branchId, date: cn.issueDate, currency: cn.currency.trim(), ref: cn.creditNoteNumber, memo: `Credit note ${cn.creditNoteNumber} — ${cn.customer.name}`,
        lines: [dr(acct.sales_revenue, sum(cn.lines, (l) => l.netAmount)), dr(acct.tax_output, sum(cn.lines, (l) => l.taxAmount)), cr(acct.accounts_receivable, sum(cn.lines, (l) => l.lineTotal))],
      };
    }
    case "customer_payment": {
      const p = await tx.customerPayment.findFirst({ where: { orgId, id }, include: { customer: { select: { name: true } } } });
      if (!p) return null;
      return {
        branchId: p.branchId, date: p.receivedOn, currency: p.currency.trim(), ref: p.paymentNumber, memo: `Receipt ${p.paymentNumber} — ${p.customer.name}`,
        lines: [dr(await moneyAccount(tx, acct, p.bankAccountId, p.method), p.amount), cr(acct.accounts_receivable, p.amount)],
      };
    }
    case "customer_refund": {
      const r = await tx.customerRefund.findFirst({ where: { orgId, id }, include: { customer: { select: { name: true } } } });
      if (!r || !r.refundNumber || !r.refundedOn) return null;
      return {
        branchId: r.branchId, date: r.refundedOn, currency: r.currency.trim(), ref: r.refundNumber, memo: `Refund ${r.refundNumber} — ${r.customer.name}`,
        lines: [dr(acct.accounts_receivable, r.amount), cr(await moneyAccount(tx, acct, r.bankAccountId, r.method), r.amount)],
      };
    }
    case "supplier_invoice": {
      const b = await tx.supplierInvoice.findFirst({ where: { orgId, id }, include: { lines: true, supplier: { select: { name: true } } } });
      if (!b || !b.billNumber || !b.invoiceDate) return null;
      const total = sum(b.lines, (l) => l.lineTotal);
      const memo = `Bill ${b.billNumber} (${b.supplierReference}) — ${b.supplier.name}`;
      if (b.isOpeningBalance) {
        return { branchId: b.branchId, date: b.invoiceDate, currency: b.currency.trim(), ref: b.billNumber, memo, lines: [dr(acct.opening_balance_equity, total, "Opening balance"), cr(acct.accounts_payable, total)] };
      }
      const byAccount = new Map<string, Prisma.Decimal>();
      for (const l of b.lines) {
        const k = keyOf(l.accountId ?? acct.purchases, l.costCentreId);
        byAccount.set(k, (byAccount.get(k) ?? ZERO).add(l.netAmount));
      }
      return {
        branchId: b.branchId, date: b.invoiceDate, currency: b.currency.trim(), ref: b.billNumber, memo,
        lines: [...[...byAccount].map(([k, v]) => { const x = splitKey(k); return dr(x.accountId, v, undefined, x.costCentreId); }), dr(acct.tax_input, sum(b.lines, (l) => l.taxAmount)), cr(acct.accounts_payable, total)],
      };
    }
    case "debit_note": {
      const n = await tx.debitNote.findFirst({ where: { orgId, id }, include: { lines: { include: { supplierInvoiceLine: { select: { accountId: true, costCentreId: true } } } }, supplier: { select: { name: true } } } });
      if (!n || !n.debitNoteNumber || !n.issueDate) return null;
      const byAccount = new Map<string, Prisma.Decimal>();
      for (const l of n.lines) {
        const k = keyOf(l.supplierInvoiceLine.accountId ?? acct.purchases, l.supplierInvoiceLine.costCentreId);
        byAccount.set(k, (byAccount.get(k) ?? ZERO).add(l.netAmount));
      }
      return {
        branchId: n.branchId, date: n.issueDate, currency: n.currency.trim(), ref: n.debitNoteNumber, memo: `Debit note ${n.debitNoteNumber} — ${n.supplier.name}`,
        lines: [dr(acct.accounts_payable, sum(n.lines, (l) => l.lineTotal)), ...[...byAccount].map(([k, v]) => { const x = splitKey(k); return cr(x.accountId, v, undefined, x.costCentreId); }), cr(acct.tax_input, sum(n.lines, (l) => l.taxAmount))],
      };
    }
    case "bank_entry": {
      const e = await tx.bankEntry.findFirst({ where: { orgId, id }, include: { bankAccount: true, toBankAccount: true } });
      if (!e) return null;
      const bank = e.bankAccount.ledgerAccountId;
      const memo = `Bank entry ${e.entryNumber} — ${e.description}`;
      const base = { branchId: e.bankAccount.branchId, date: e.entryDate, currency: e.currency.trim(), ref: e.entryNumber, memo };
      if (e.kind === "transfer") return { ...base, lines: [dr(e.toBankAccount!.ledgerAccountId, e.amount, `From ${e.bankAccount.name}`), cr(bank, e.amount, `To ${e.toBankAccount!.name}`)] };
      if (e.kind === "receipt") return { ...base, lines: [dr(bank, e.amount), cr(e.counterAccountId!, e.amount, e.description, e.costCentreId)] };
      return { ...base, lines: [dr(e.counterAccountId!, e.amount, e.description, e.costCentreId), cr(bank, e.amount)] };
    }
    case "supplier_payment": {
      const p = await tx.supplierPayment.findFirst({ where: { orgId, id }, include: { supplier: { select: { name: true } } } });
      if (!p || !p.paymentNumber || !p.paidOn) return null;
      return {
        branchId: p.branchId, date: p.paidOn, currency: p.currency.trim(), ref: p.paymentNumber, memo: `Payment ${p.paymentNumber} — ${p.supplier.name}`,
        lines: [dr(acct.accounts_payable, p.amount), cr(await moneyAccount(tx, acct, p.bankAccountId, p.method), p.amount)],
      };
    }
  }
}

/** When the document was voided (the reversal's date). */
async function voidedOn(tx: Prisma.TransactionClient, orgId: string, kind: PostableKind, id: string): Promise<Date | null> {
  const pick = { where: { orgId, id }, select: { voidedAt: true } } as const;
  const row =
    kind === "invoice" ? await tx.invoice.findFirst(pick)
    : kind === "credit_note" ? await tx.creditNote.findFirst(pick)
    : kind === "customer_payment" ? await tx.customerPayment.findFirst(pick)
    : kind === "customer_refund" ? await tx.customerRefund.findFirst(pick)
    : kind === "supplier_invoice" ? await tx.supplierInvoice.findFirst(pick)
    : kind === "debit_note" ? await tx.debitNote.findFirst(pick)
    : kind === "bank_entry" ? await tx.bankEntry.findFirst(pick)
    : await tx.supplierPayment.findFirst(pick);
  return row?.voidedAt ? utcDay(row.voidedAt) : null;
}

async function insertEntry(
  tx: Prisma.TransactionClient, orgId: string, userId: string | null, e: DraftEntry,
  source: { type: string; id: string | null; event: string | null; reversesEntryId?: string | null; clientRequestId?: string | null },
) {
  const lines = e.lines.filter((l) => l.debit.greaterThan(0) || l.credit.greaterThan(0));
  if (lines.length < 2) return null; // nothing to post (e.g. a zero-value document)
  const entryNumber = await nextEntryNumber(tx, orgId);
  const entry = await tx.journalEntry.create({
    data: {
      orgId, branchId: e.branchId, entryNumber, entryDate: e.date, currency: e.currency, sourceType: source.type, sourceId: source.id,
      sourceEvent: source.event, sourceRef: e.ref, reversesEntryId: source.reversesEntryId ?? null, memo: e.memo,
      clientRequestId: source.clientRequestId ?? null, createdById: userId,
    },
  });
  await tx.journalLine.createMany({
    data: lines.map((l, i) => ({ orgId, journalEntryId: entry.id, lineNo: i + 1, accountId: l.accountId, debit: l.debit, credit: l.credit, memo: l.memo ?? null, costCentreId: l.costCentreId ?? null })),
  });
  return entry;
}

/** Posts one balanced entry for a non-document source (fixed assets, depreciation), keyed for idempotency. */
export async function postSourcedEntry(
  tx: Prisma.TransactionClient, orgId: string, userId: string | null,
  e: { branchId: string | null; date: Date; currency: string; ref: string | null; memo: string; lines: { accountId: string; debit?: Prisma.Decimal; credit?: Prisma.Decimal; memo?: string | null; costCentreId?: string | null }[] },
  source: { type: "fixed_asset" | "depreciation" | "year_end"; id: string; event: string },
) {
  const done = await tx.journalEntry.findFirst({ where: { orgId, sourceType: source.type, sourceId: source.id, sourceEvent: source.event } });
  if (done) return done;
  return insertEntry(tx, orgId, userId, { ...e, lines: e.lines.map((l) => ({ accountId: l.accountId, debit: l.debit ?? ZERO, credit: l.credit ?? ZERO, memo: l.memo ?? null, costCentreId: l.costCentreId ?? null })) }, source);
}

/**
 * Posts the ledger entry for one document event, inside the caller's transaction. Idempotent: an
 * event already posted returns the existing entry. Returns null when there is nothing to post.
 */
export async function postLedgerForDocument(tx: Prisma.TransactionClient, orgId: string, userId: string | null, ev: DocumentEvent) {
  const done = await tx.journalEntry.findFirst({ where: { orgId, sourceType: ev.kind, sourceId: ev.id, sourceEvent: ev.event } });
  if (done) return done;
  if (ev.event === "post") {
    const acct = await ensureDefaultChart(tx, orgId);
    const e = await buildPostEntry(tx, orgId, ev.kind, ev.id, acct);
    if (!e) return null;
    return insertEntry(tx, orgId, userId, e, { type: ev.kind, id: ev.id, event: "post" });
  }
  // A void reverses the original entry; nothing was posted (a draft voided) -> nothing to reverse.
  const original = await tx.journalEntry.findFirst({ where: { orgId, sourceType: ev.kind, sourceId: ev.id, sourceEvent: "post" }, include: { lines: { orderBy: { lineNo: "asc" } } } });
  if (!original) return null;
  const date = (await voidedOn(tx, orgId, ev.kind, ev.id)) ?? utcDay(new Date());
  return insertEntry(
    tx, orgId, userId,
    {
      branchId: original.branchId, date, currency: original.currency.trim(), ref: original.sourceRef, memo: `Reversal of ${original.entryNumber} (${original.sourceRef ?? ev.kind} voided)`,
      lines: original.lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit, memo: l.memo, costCentreId: l.costCentreId })),
    },
    { type: ev.kind, id: ev.id, event: "void", reversesEntryId: original.id },
  );
}


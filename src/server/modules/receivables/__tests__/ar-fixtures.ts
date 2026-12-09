/* eslint-disable @typescript-eslint/no-explicit-any -- test fixture: service views are loose projections, same convention as the *.test.ts suites. */
// Shared fixtures for receivables (and other sales-side) suites: a fresh organization with a
// customer, a warehouse of raw material, finished stock produced through the real services,
// confirmed orders, dispatches, issued invoices and payments. Real PostgreSQL, no mocks.
import { randomUUID } from "node:crypto";
import { createTestOrg, ownerSession, type TestOrg } from "../../iam/__tests__/test-helpers";
import { createCustomer } from "../../customers/customer-service";
import { createJob, transitionJob } from "../../production/job-service";
import { recordOutput } from "../../production/output-service";
import { productWithActiveBom } from "../../production/__tests__/production-helpers";
import { createWarehouse } from "../../inventory/warehouse-service";
import { receiveStock } from "../../inventory/stock-service";
import { issueMaterialToJob } from "../../inventory/material-issue-service";
import { receiveFinishedGoods } from "../../inventory/finished-goods-service";
import { createDispatch } from "../../inventory/dispatch-service";
import { confirmSalesOrder, createSalesOrder } from "../../sales/sales-order-service";
import { createInvoiceDraft, issueInvoice } from "../invoice-service";
import { recordPayment } from "../payment-service";
import { isoDate, todayUtc } from "../ar-math";
import type { AuthenticatedSession } from "../../iam/session-service";

export const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));
export const daysAhead = (n: number) => isoDate(new Date(todayUtc().getTime() + n * 86_400_000));

export interface World {
  org: TestOrg;
  owner: AuthenticatedSession;
  customer: { id: string; name: string };
  warehouse: { id: string };
  productId: string;
  materialId: string;
}

export async function world(label: string, branchId?: string): Promise<World> {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const customer = (await createCustomer(owner, { name: `Customer ${label}` })) as any;
  const warehouse = await createWarehouse(owner, { branchId: branchId ?? org.branchId, name: `WH ${label}` });
  const { product, materialItems } = await productWithActiveBom(owner, [{ uom: "kg", standardCost: 5, standardCostCurrency: "USD", bomQty: 1 }]);
  const materialId = materialItems[0]!.id;
  await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: warehouse.id, itemId: materialId, quantity: 10_000, unitCost: 5, currency: "USD" });
  return { org, owner, customer, warehouse, productId: product.id, materialId };
}

/** Produce `qty` good units into an active finished-goods batch, ready to dispatch. */
export async function stock(w: World, qty: number) {
  const j = (await createJob(w.owner, { branchId: w.org.branchId, productItemId: w.productId, plannedQty: qty })) as any;
  await transitionJob(w.owner, j.id, { status: "released" });
  await issueMaterialToJob(w.owner, j.id, { clientRequestId: randomUUID(), materialItemId: w.materialId, warehouseId: w.warehouse.id, quantity: qty });
  await recordOutput(w.owner, j.id, { clientRequestId: randomUUID(), goodQty: qty });
  await receiveFinishedGoods(w.owner, j.id, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, quantity: qty });
}

export async function confirmedOrder(w: World, lines: { qty: number; price: number }[], currency = "USD") {
  const draft: any = await createSalesOrder(w.owner, {
    branchId: w.org.branchId,
    customerId: w.customer.id,
    currency,
    lines: lines.map((l) => ({ itemId: w.productId, quantity: l.qty, unitPrice: l.price })),
  });
  return (await confirmSalesOrder(w.owner, draft.id)) as any;
}

export async function ship(w: World, order: any, perLine: number[]) {
  await createDispatch(w.owner, order.id, {
    clientRequestId: randomUUID(),
    warehouseId: w.warehouse.id,
    lines: perLine.map((q, i) => ({ salesOrderLineId: order.lines[i].id, quantity: q })).filter((l) => l.quantity > 0),
  });
}

/** An order of `qty` @ `price`, `shipped` of it dispatched. */
export async function shippedOrder(w: World, qty: number, price: number, shipped: number, currency = "USD") {
  await stock(w, shipped);
  const order = await confirmedOrder(w, [{ qty, price }], currency);
  await ship(w, order, [shipped]);
  return order;
}

export async function issuedInvoice(w: World, order: any, opts: { issueDate?: string; dueDate?: string } = {}) {
  const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
  return (await issueInvoice(w.owner, invoice.id, { issueDate: opts.issueDate, dueDate: opts.dueDate ?? daysAhead(30) })) as any;
}

export const pay = (w: World, amount: number, extra: Record<string, unknown> = {}) =>
  recordPayment(w.owner, {
    clientRequestId: randomUUID(),
    branchId: w.org.branchId,
    customerId: w.customer.id,
    currency: "USD",
    amount,
    receivedOn: isoDate(todayUtc()),
    method: "bank_transfer",
    ...extra,
  });


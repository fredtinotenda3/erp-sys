// Reference-data lookups shared by pages. Each one calls an existing service
// (so capability + org scope are enforced) and degrades to an empty map when
// the caller lacks access, with an `available` flag so pages can say "name
// unavailable" instead of silently showing blanks or ids as if they were names.
import { listItems } from "../../src/server/modules/catalog/item-service";
import { toItemViews } from "../../src/server/modules/catalog/item-view";
import { listUsers } from "../../src/server/modules/iam/user-service";
import { listCustomers } from "../../src/server/modules/customers/customer-service";
import { listSuppliers } from "../../src/server/modules/suppliers/supplier-service";
import { listWarehouses } from "../../src/server/modules/inventory/warehouse-service";
import { listCurrencies } from "../../src/server/modules/costing/currency-service";
import { listWorkCentres, listMachines } from "../../src/server/modules/production/machine-service";
import { listMoulds } from "../../src/server/modules/production/mould-service";
import type { Currency, Customer, Item, Machine, Mould, Supplier, UserLite, Warehouse, WorkCentre } from "../api-types";
import { load, type PageContext } from "./page-context";

export interface Lookup<T> {
  list: T[];
  byId: Map<string, T>;
  available: boolean;
}

function toLookup<T extends { id: string }>(list: T[] | null): Lookup<T> {
  const l = list ?? [];
  return { list: l, byId: new Map(l.map((x) => [x.id, x])), available: list !== null };
}

/** Items with cost fields already removed for roles without cost:read (item-view.ts). */
export async function loadItems(ctx: PageContext, filter: Parameters<typeof listItems>[1] = {}): Promise<Lookup<Item>> {
  if (!ctx.can("item:read")) return toLookup<Item>(null);
  const r = await load<Item[]>(async () => toItemViews(ctx.session.role, await listItems(ctx.session, filter)));
  return toLookup(r.ok ? r.data : null);
}

export async function loadUsers(ctx: PageContext): Promise<Lookup<UserLite>> {
  if (!ctx.can("user:read")) return toLookup<UserLite>(null);
  const r = await load<UserLite[]>(async () => (await listUsers(ctx.session)).map((u) => ({ id: u.id, fullName: u.fullName })));
  return toLookup(r.ok ? r.data : null);
}

export async function loadCustomers(ctx: PageContext): Promise<Lookup<Customer>> {
  if (!ctx.can("customer:read")) return toLookup<Customer>(null);
  const r = await load<Customer[]>(async () => {
    const rows = await listCustomers(ctx.session);
    return rows.map((c) => ({ id: c.id, name: c.name, status: c.status }));
  });
  return toLookup(r.ok ? r.data : null);
}

export async function loadSuppliers(ctx: PageContext): Promise<Lookup<Supplier>> {
  if (!ctx.can("supplier:read")) return toLookup<Supplier>(null);
  const r = await load<Supplier[]>(async () => {
    const rows = await listSuppliers(ctx.session);
    return rows.map((s) => ({ id: s.id, name: s.name, status: s.status }));
  });
  return toLookup(r.ok ? r.data : null);
}

export async function loadWarehouses(ctx: PageContext): Promise<Lookup<Warehouse>> {
  if (!ctx.can("stock:read")) return toLookup<Warehouse>(null);
  const r = await load<Warehouse[]>(() => listWarehouses(ctx.session));
  return toLookup(r.ok ? r.data : null);
}

export async function loadWorkCentres(ctx: PageContext, filter: Parameters<typeof listWorkCentres>[1] = {}): Promise<Lookup<WorkCentre>> {
  if (!ctx.can("machine:read")) return toLookup<WorkCentre>(null);
  const r = await load<WorkCentre[]>(() => listWorkCentres(ctx.session, filter));
  return toLookup(r.ok ? r.data : null);
}

export async function loadMachines(ctx: PageContext, filter: Parameters<typeof listMachines>[1] = {}): Promise<Lookup<Machine>> {
  if (!ctx.can("machine:read")) return toLookup<Machine>(null);
  const r = await load<Machine[]>(() => listMachines(ctx.session, filter));
  return toLookup(r.ok ? r.data : null);
}

/** Milestone 6. Gated on mould:read (not machine:read) -- every role that can see moulds, not every role that can see machines; the two capability sets overlap but are not identical (see authz.ts). */
export async function loadMoulds(ctx: PageContext, filter: Parameters<typeof listMoulds>[1] = {}): Promise<Lookup<Mould>> {
  if (!ctx.can("mould:read")) return toLookup<Mould>(null);
  const r = await load<Mould[]>(() => listMoulds(ctx.session, filter));
  return toLookup(r.ok ? r.data : null);
}

export async function loadCurrencies(): Promise<Currency[]> {
  const r = await load<Currency[]>(() => listCurrencies());
  return r.ok ? r.data : [];
}

export function itemLabel(item: Pick<Item, "name" | "sku"> | undefined, fallbackId?: string): string {
  if (item) return `${item.name} (${item.sku})`;
  return fallbackId ? `Item ${fallbackId.slice(0, 8)}` : "Unknown item";
}

/** Active tax rates for invoice/credit forms; empty when the caller can't read them. */
export async function loadTaxRateOptions(ctx: PageContext) {
  const { listTaxRates } = await import("../../src/server/modules/tax/tax-rate-service");
  const r = await load<Awaited<ReturnType<typeof listTaxRates>>>(async () => listTaxRates(ctx.session, { activeOnly: true }));
  return r.ok ? r.data.map((t) => ({ id: t.id, code: t.code, name: t.name, ratePercent: t.ratePercent, isDefault: t.isDefault, isActive: t.isActive })) : [];
}

/** The organization's default for "prices include tax" on new invoices (false when unreadable). */
export async function loadPricesIncludeTaxDefault(ctx: PageContext) {
  const { getTaxSettings } = await import("../../src/server/modules/tax/tax-rate-service");
  const r = await load<Awaited<ReturnType<typeof getTaxSettings>>>(() => getTaxSettings(ctx.session));
  return r.ok ? r.data.pricesIncludeTaxDefault : false;
}

/** Ledger accounts for pickers ("1000 · Cash on hand"); empty when the caller can't read the chart. */
export async function loadLedgerAccountOptions(ctx: PageContext, types?: string[]) {
  if (!ctx.can("gl:read") && !ctx.can("bill:create")) return [];
  const { listAccounts } = await import("../../src/server/modules/ledger/ledger-service");
  const r = await load<Awaited<ReturnType<typeof listAccounts>>>(() => listAccounts(ctx.session));
  if (!r.ok) return [];
  return r.data.filter((a) => !types || types.includes(a.type)).map((a) => ({ id: a.id, label: `${a.code} · ${a.name}`, type: a.type, systemKey: a.systemKey }));
}

/** Active bank and cash accounts for payment forms; empty when there are none or the caller can't use them. */
export async function loadBankAccountOptions(ctx: PageContext): Promise<{ id: string; name: string; currency: string; kind: "bank" | "cash" }[]> {
  if (!ctx.can("bank:read") && !ctx.can("payment:record") && !ctx.can("supplier_payment:record") && !ctx.can("refund:record")) return [];
  const { listBankAccounts } = await import("../../src/server/modules/bank/bank-service");
  const r = await load<Awaited<ReturnType<typeof listBankAccounts>>>(() => listBankAccounts(ctx.session));
  return r.ok ? r.data.map((a) => ({ id: a.id, name: a.name, currency: a.currency, kind: a.kind })) : [];
}

/** Active cost centres for forms (journal lines, bill lines, bank entries, budgets); empty if none or no access. */
export async function loadCostCentreOptions(ctx: PageContext): Promise<{ id: string; label: string }[]> {
  if (!["gl:read", "budget:read", "bill:create", "bank:entry", "cost_centre:manage"].some((c) => ctx.can(c as Parameters<PageContext["can"]>[0]))) return [];
  const { listCostCentres } = await import("../../src/server/modules/ledger/cost-centre-service");
  const r = await load<Awaited<ReturnType<typeof listCostCentres>>>(() => listCostCentres(ctx.session));
  return r.ok ? r.data.map((c) => ({ id: c.id, label: `${c.code} · ${c.name}` })) : [];
}

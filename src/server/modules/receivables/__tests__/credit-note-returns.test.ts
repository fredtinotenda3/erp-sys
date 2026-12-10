// Credit notes that bring goods back into stock -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { confirmedOrder, issuedInvoice, ship, shippedOrder, world, type World } from "./ar-fixtures";
import { createCreditNoteDraft, getCreditableLines, issueCreditNote, voidCreditNote } from "../credit-note-service";
import { listStockBalances } from "../../inventory/stock-service";
import { findBalanceMismatches } from "../../inventory/reconciliation";
import { prisma } from "../../../shared/db";
import { ConflictError, ValidationError } from "../../../shared/errors";

const onHand = async (w: World) => (((await listStockBalances(w.owner, { itemId: w.productId, warehouseId: w.warehouse.id })) as any[])[0]?.quantity ?? 0).toString();
const draft = (w: World, invoiceId: string, lines: { invoiceLineId: string; quantity: number; unitPrice?: number; returnToStock?: boolean }[]) =>
  createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId, reason: "goods came back", lines });

describe("credit notes returning goods to stock", () => {
  it("puts returned goods back into the batch they left, at the cost they left at, only when issued", async () => {
    const w = await world("cnr-flow");
    const order = await shippedOrder(w, 10, 20, 10);
    const inv = await issuedInvoice(w, order);
    const lineId = inv.lines[0].id;
    expect(await onHand(w)).toBe("0");
    expect((await getCreditableLines(w.owner, inv.id)).lines[0]).toMatchObject({ returnableQty: "10" });

    const d = await draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 3, returnToStock: true }]);
    expect(d.creditNote.lines[0]).toMatchObject({ returnToStock: true, returned: [] });
    expect(await onHand(w)).toBe("0"); // a draft moves nothing

    const issued = await issueCreditNote(w.owner, d.creditNote.id);
    expect(await onHand(w)).toBe("3");
    const ret = await prisma.creditNoteReturn.findMany({ where: { creditNoteId: d.creditNote.id } });
    expect(ret).toHaveLength(1);
    const back = await prisma.stockMovement.findUniqueOrThrow({ where: { id: ret[0]!.stockMovementId } });
    const out = await prisma.stockMovement.findFirstOrThrow({ where: { itemId: w.productId, movementType: "sale_delivery" } });
    expect(back).toMatchObject({ movementType: "customer_return", referenceType: "credit_note", referenceId: d.creditNote.id });
    expect(back.quantity.toString()).toBe("3");
    expect(back.unitCost!.toString()).toBe(out.unitCost!.toString()); // valued at the dispatch cost, not invented
    expect(issued.lines[0]!.returned).toEqual([expect.objectContaining({ quantity: "3", reversed: false })]);
    expect((await getCreditableLines(w.owner, inv.id)).lines[0]).toMatchObject({ returnableQty: "7" });
    expect(await findBalanceMismatches(w.org.organizationId)).toEqual([]);

    // Voiding takes the goods back out of the batch and the ledger.
    await voidCreditNote(w.owner, d.creditNote.id, { reason: "customer kept the goods" });
    expect(await onHand(w)).toBe("0");
    expect((await prisma.creditNoteReturn.findFirstOrThrow({ where: { creditNoteId: d.creditNote.id } })).reversedAt).not.toBeNull();
    expect((await getCreditableLines(w.owner, inv.id)).lines[0]).toMatchObject({ returnableQty: "10" });
    expect(await findBalanceMismatches(w.org.organizationId)).toEqual([]);
  });

  it("refuses returns beyond what was dispatched, at a corrected price, or a void after the goods have gone again", async () => {
    const w = await world("cnr-bounds");
    const order = await shippedOrder(w, 10, 20, 4); // only 4 dispatched
    const inv = await issuedInvoice(w, order);
    const lineId = inv.lines[0].id;
    await expect(draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 5, returnToStock: true }])).rejects.toThrow(/more than the invoiced|only 4/);
    await expect(draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 1, unitPrice: 5, returnToStock: true }])).rejects.toBeInstanceOf(ValidationError);

    // Returns are bounded by what was dispatched (4): 2 + 1 issued leaves 1 that can come back.
    const a = await draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 2, returnToStock: true }]);
    const b = await draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 1, returnToStock: true }]);
    await issueCreditNote(w.owner, a.creditNote.id);
    await issueCreditNote(w.owner, b.creditNote.id);
    await expect(draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 1.5, returnToStock: true }])).rejects.toThrow(/only 1 /);
    const c = await draft(w, inv.id, [{ invoiceLineId: lineId, quantity: 0.5 }]); // financial-only still fine
    expect(c.creditNote.lines[0]!.returnToStock).toBe(false);
    // The database bounds it too, whatever the service did.
    const ret = await prisma.creditNoteReturn.findFirstOrThrow({ where: { creditNoteId: a.creditNote.id } });
    await expect(prisma.creditNoteReturn.update({ where: { id: ret.id }, data: { quantity: 9 } })).rejects.toThrow(/only be reversed|permission denied/);
    await expect(prisma.creditNoteReturn.delete({ where: { id: ret.id } })).rejects.toThrow();

    // The 3 returned units are dispatched again to another order: voiding a now refuses.
    const other = await confirmedOrder(w, [{ qty: 3, price: 20 }]);
    await ship(w, other, [3]);
    await expect(voidCreditNote(w.owner, a.creditNote.id, { reason: "trying to void" })).rejects.toBeInstanceOf(ConflictError);
    expect((await prisma.creditNote.findUniqueOrThrow({ where: { id: a.creditNote.id } })).status).toBe("issued");
  });
});

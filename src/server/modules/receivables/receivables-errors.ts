// Gives the receivables triggers' refusals (migration
// 20261209110000_invoicing_and_receivables) an HTTP-friendly shape. The
// services check the same rules first under their own locks, so in normal use
// these only fire on a genuine race; the trigger is the guarantee, this is the
// translation. Same approach as inventory/stock-errors.ts.
import { ConflictError } from "../../shared/errors";

function messageOf(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return `${err.message} ${cause instanceof Error ? cause.message : ""}`;
  }
  return String(err);
}

const RULES: [RegExp, string][] = [
  [/would exceed the dispatched quantity/, "Another invoice claimed part of this shipment at the same time -- reload and try again"],
  [/exceeds the payment's unallocated amount/, "This payment does not have that much left to allocate"],
  [/exceeds the invoice's outstanding amount/, "That is more than the invoice still has outstanding"],
  [/has payments allocated to it/, "This invoice has payments allocated to it; void those payments before voiding the invoice"],
  [/can only be allocated to issued invoices/, "Payments can only be allocated to issued invoices"],
  [/Cannot allocate from a void payment/, "This payment has been voided"],
  [/does not match invoice currency/, "The payment and the invoice are in different currencies"],
  [/belong to different (customers|branches)/, "The payment and the invoice belong to different customers or branches"],
  [/(issued|void) invoice cannot be changed|Lines of an (issued|void) invoice/, "This invoice can no longer be changed"],
  [/void payment cannot be changed|recorded payment can only be voided/, "This payment can no longer be changed"],
  [/has credit notes; void them/, "This invoice has credit notes; void them before voiding the invoice"],
  [/Crediting .* more would exceed invoice line total/, "That would credit more than was invoiced on this line (another credit note may have claimed it meanwhile)"],
  [/Only an issued invoice can be credited/, "Only an issued invoice can be credited"],
  [/(issued|void) credit note cannot be changed|Lines of an (issued|void) credit note/, "This credit note can no longer be changed"],
];

export function mapReceivablesDbError(err: unknown): unknown {
  if (err instanceof ConflictError) return err;
  const m = messageOf(err);
  for (const [re, message] of RULES) if (re.test(m)) return new ConflictError(message);
  return err;
}

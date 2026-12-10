// Gives the payables triggers' refusals (migration 20261212090000_accounts_payable) an HTTP-friendly
// shape. The services check the same rules first under their own locks, so in normal use these only
// fire on a genuine race; the trigger is the guarantee, this is the translation.
import { ConflictError } from "../../shared/errors";

function messageOf(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return `${err.message} ${cause instanceof Error ? cause.message : ""}`;
  }
  return String(err);
}

const RULES: [RegExp, string][] = [
  [/supplier_invoice_supplier_reference_live_key|Unique constraint failed.*supplier_reference/, "This supplier already has a bill with that invoice number"],
  [/would exceed the quantity accepted at goods receipt/, "That is more than was accepted at goods receipt and not yet billed (another bill may have claimed it meanwhile)"],
  [/Debiting .* more would exceed bill line total/, "That would debit more than was billed on this line (another debit note may have claimed it meanwhile)"],
  [/Only a posted bill can be debited/, "Only a posted bill can be debited"],
  [/Allocation exceeds the supplier payment's unallocated amount/, "This payment does not have that much left to allocate"],
  [/Allocation exceeds what the bill still owes/, "That is more than the bill still owes"],
  [/Only a recorded supplier payment can be allocated/, "Only a recorded payment can be allocated"],
  [/can only be allocated to posted bills/, "Payments can only be allocated to posted bills"],
  [/does not match bill currency/, "The payment and the bill are in different currencies"],
  [/belong to different suppliers or branches/, "The payment and the bill belong to different suppliers or branches"],
  [/has payments allocated to it; void those payments before voiding the bill/, "This bill has payments allocated to it; void those payments before voiding the bill"],
  [/has debit notes; void them before voiding the bill/, "This bill has debit notes; void them before voiding the bill"],
  [/(posted|void) bill cannot be changed|Lines of a (posted|void) bill/, "This bill can no longer be changed"],
  [/(issued|void) debit note cannot be changed|Lines of a (issued|void) debit note/, "This debit note can no longer be changed"],
  [/recorded supplier payment can only be voided|void supplier payment cannot be changed/, "This payment can no longer be changed"],
];

export function mapPayablesDbError(err: unknown): unknown {
  if (err instanceof ConflictError) return err;
  const m = messageOf(err);
  for (const [re, message] of RULES) if (re.test(m)) return new ConflictError(message);
  return err;
}

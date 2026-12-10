"use client";

import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";

/** Deactivate (no new payments or entries) or reactivate a bank account. Accounts are never deleted. */
export function AccountActiveToggle({ id, isActive }: { id: string; isActive: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  return (
    <span className="inline-flex items-center gap-1">
      <Button type="button" variant="outline" disabled={sub.pending} onClick={async () => { const r = await sub.run(() => apiRequest(`/api/v1/bank/accounts/${id}`, { method: "PATCH", body: { isActive: !isActive } })); if (r?.ok) router.refresh(); }}>{isActive ? "Deactivate" : "Reactivate"}</Button>
      {sub.error ? <span className="text-xs text-destructive">{sub.error}</span> : null}
    </span>
  );
}

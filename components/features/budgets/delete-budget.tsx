"use client";

import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";

import { Button } from "../../ui/button";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";

export function DeleteBudgetButton({ id }: { id: string }) {
  const router = useRouter();
  const sub = useSubmission();
  return (
    <span className="inline-flex items-center gap-1">
      <Button type="button" variant="ghost" disabled={sub.pending} onClick={async () => {
        if (!window.confirm("Delete this draft budget?")) return;
        const r = await sub.run(() => apiRequest(`/api/v1/budgets/${id}`, { method: "DELETE" }));
        if (r?.ok) { router.push("/budgets"); router.refresh(); }
      }}><Trash2 /> Delete draft</Button>
      {sub.error ? <span className="text-xs text-destructive">{sub.error}</span> : null}
    </span>
  );
}

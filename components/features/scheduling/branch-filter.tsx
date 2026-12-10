import { FilterBar, FilterField } from "../shared/filter-bar";
import { Select } from "../../ui/select";
import type { PageContext } from "../../../lib/server/page-context";

/** The branch a branch-scoped page works on: ?branch=, else the branch picked in the top bar, else the first. */
export function pickBranch(ctx: PageContext, requested: string | undefined): string | null {
  const mine = ctx.me.branches.map((b) => b.id);
  if (requested && mine.includes(requested)) return requested;
  return ctx.selectedBranchId ?? mine[0] ?? null;
}

/** A GET filter with the branch select (plus any extra fields), for branch-scoped planning pages. */
export function BranchFilter({ ctx, branchId, resetHref, children }: { ctx: PageContext; branchId: string | null; resetHref: string; children?: React.ReactNode }) {
  if (ctx.me.branches.length <= 1 && !children) return null;
  return (
    <FilterBar resetHref={resetHref}>
      <FilterField id="f-branch" label="Branch">
        <Select id="f-branch" name="branch" defaultValue={branchId ?? ""}>
          {ctx.me.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </Select>
      </FilterField>
      {children}
    </FilterBar>
  );
}

/** Minutes as "3 h 20 min" / "45 min". */
export function formatMinutes(m: number | null | undefined): string {
  if (m === null || m === undefined) return "—";
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  return h ? (r ? `${h} h ${r} min` : `${h} h`) : `${r} min`;
}

/** A percentage, or a dash when there is no basis for one (never 0). */
export function formatPct(p: number | null | undefined): string {
  return p === null || p === undefined ? "—" : `${p.toFixed(1)}%`;
}

import { PostAction } from "../shared/post-action";

/** The next step a CAPA allows the viewer: implement (owner or QMS manager), verify / reject (someone else), cancel. */
export function CapaActions({ capa, me, canManage, canVerify }: {
  capa: { id: string; status: string; owner: { id: string }; implementedById: string | null };
  me: string;
  canManage: boolean;
  canVerify: boolean;
}) {
  const path = `/api/v1/quality/capas/${capa.id}/progress`;
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {capa.status === "open" && (canManage || capa.owner.id === me) ? <PostAction path={path} extraBody={{ action: "implement" }} label="Implemented" variant="outline" title="Record the action taken" reason={{ field: "note", label: "What was done", minLength: 3 }} /> : null}
      {capa.status === "implemented" && canVerify && capa.implementedById !== me ? (
        <>
          <PostAction path={path} extraBody={{ action: "verify" }} label="Verify" title="Verify effectiveness" description="Confirm the action worked: the problem hasn't recurred." reason={{ field: "note", label: "Evidence", minLength: 3 }} />
          <PostAction path={path} extraBody={{ action: "reject" }} label="Not effective" variant="outline" title="Send back as not effective" reason={{ field: "note", label: "Why it isn't effective", minLength: 3 }} />
        </>
      ) : null}
      {capa.status === "open" && canManage ? <PostAction path={path} extraBody={{ action: "cancel" }} label="Cancel" variant="outline" title="Cancel this CAPA" reason={{ field: "note", label: "Reason", minLength: 3 }} /> : null}
    </div>
  );
}

// Server-rendered individuals (I) and moving-range (MR) charts as SVG: no client JS, prints cleanly.
// Points with a signal are drawn as red diamonds; spec limits (from the characteristic) as dashed lines.
interface Point { value: number; movingRange: number | null; signals: string[]; at: string; ref: string | null; source: string }

function Chart({ title, values, centre, ucl, lcl, specs, flags, labels }: {
  title: string; values: (number | null)[]; centre: number; ucl: number; lcl: number | null;
  specs?: { label: string; value: number }[]; flags: boolean[]; labels: string[];
}) {
  const W = 760, H = 220, L = 52, R = 80, T = 14, B = 26;
  const present = values.filter((v): v is number => v !== null);
  const all = [...present, ucl, centre, ...(lcl !== null ? [lcl] : []), ...(specs ?? []).map((s) => s.value)];
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.08;
  lo -= pad; hi += pad;
  const x = (i: number) => L + (values.length <= 1 ? 0 : (i / (values.length - 1)) * (W - L - R));
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const line = (v: number, label: string, cls: string, dash?: string) => (
    <g key={label}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={cls} strokeDasharray={dash} /><text x={W - R + 4} y={y(v) + 4} className="fill-muted-foreground text-[10px]">{label} {v.toFixed(3)}</text></g>
  );
  const pts = values.map((v, i) => (v === null ? null : [x(i), y(v)] as const));
  const path = pts.reduce((d, p, i) => (p ? `${d}${d && pts[i - 1] ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}` : d), "");
  return (
    <figure className="mb-4">
      <figcaption className="mb-1 text-sm font-semibold">{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={title}>
        {line(ucl, "UCL", "stroke-status-danger")}
        {line(centre, "CL", "stroke-foreground")}
        {lcl !== null ? line(lcl, "LCL", "stroke-status-danger") : null}
        {(specs ?? []).map((s) => line(s.value, s.label, "stroke-status-warning", "4 3"))}
        <path d={path} fill="none" className="stroke-primary" strokeWidth={1.5} />
        {pts.map((p, i) => p ? (flags[i]
          ? <rect key={i} x={p[0] - 4} y={p[1] - 4} width={8} height={8} transform={`rotate(45 ${p[0]} ${p[1]})`} className="fill-status-danger"><title>{labels[i]}</title></rect>
          : <circle key={i} cx={p[0]} cy={p[1]} r={3} className="fill-primary"><title>{labels[i]}</title></circle>) : null)}
        <text x={L - 6} y={y(hi - pad) + 4} textAnchor="end" className="fill-muted-foreground text-[10px]">{(hi - pad).toFixed(2)}</text>
        <text x={L - 6} y={y(lo + pad) + 4} textAnchor="end" className="fill-muted-foreground text-[10px]">{(lo + pad).toFixed(2)}</text>
        <text x={L} y={H - 6} className="fill-muted-foreground text-[10px]">oldest</text>
        <text x={W - R} y={H - 6} textAnchor="end" className="fill-muted-foreground text-[10px]">latest</text>
      </svg>
    </figure>
  );
}

export function SpcCharts({ points, limits, specMin, specMax }: { points: Point[]; limits: { mean: number; ucl: number; lcl: number; mrBar: number; mrUcl: number }; specMin: number | null; specMax: number | null }) {
  const labels = points.map((p) => `${p.value} · ${p.source}${p.ref ? ` ${p.ref}` : ""} · ${new Date(p.at).toISOString().slice(0, 16).replace("T", " ")} UTC${p.signals.length ? ` · ${p.signals.join("; ")}` : ""}`);
  const specs = [...(specMax !== null ? [{ label: "USL", value: specMax }] : []), ...(specMin !== null ? [{ label: "LSL", value: specMin }] : [])];
  return (
    <>
      <Chart title="Individuals" values={points.map((p) => p.value)} centre={limits.mean} ucl={limits.ucl} lcl={limits.lcl} specs={specs} flags={points.map((p) => p.signals.length > 0)} labels={labels} />
      <Chart title="Moving range" values={points.map((p) => p.movingRange)} centre={limits.mrBar} ucl={limits.mrUcl} lcl={null} flags={points.map(() => false)} labels={labels} />
    </>
  );
}

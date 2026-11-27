import { useMemo } from 'react';

const EDGE_COLORS = { REFERENCES: 'var(--teal)', SUPERSEDES: 'var(--indigo-light)', CONFLICTS_WITH: 'var(--red)', EXCEPTION_TO: 'var(--amber)' };

/** Deterministic, dependency-free force-ish layout (fixed iterations). */
export function layoutGraph(nodes, edges, w = 760, h = 460, iterations = 120) {
  const n = nodes.length;
  const pos = nodes.map((nd, i) => {
    const a = (2 * Math.PI * i) / Math.max(n, 1);
    return { id: nd.id, x: w / 2 + Math.cos(a) * w * 0.35, y: h / 2 + Math.sin(a) * h * 0.35, vx: 0, vy: 0 };
  });
  const idx = new Map(pos.map((p, i) => [p.id, i]));
  const k = Math.sqrt((w * h) / Math.max(n, 1)) * 0.6;
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = pos[i], b = pos[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        const d = Math.max(Math.hypot(dx, dy), 0.01);
        const f = (k * k) / d / 50;
        dx /= d; dy /= d;
        a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
      }
    }
    for (const e of edges) {
      const a = pos[idx.get(e.source)], b = pos[idx.get(e.target)];
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.max(Math.hypot(dx, dy), 0.01);
      const f = (d * d) / k / 200;
      a.vx += (dx / d) * f; a.vy += (dy / d) * f; b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
    }
    for (const p of pos) {
      p.vx += (w / 2 - p.x) * 0.002; p.vy += (h / 2 - p.y) * 0.002;
      p.x = Math.min(w - 30, Math.max(30, p.x + p.vx)); p.y = Math.min(h - 20, Math.max(20, p.y + p.vy));
      p.vx *= 0.6; p.vy *= 0.6;
    }
  }
  return pos;
}

export function GraphView({ data, onNodeClick }) {
  const nodes = useMemo(() => (data?.nodes || []).slice(0, 150), [data]);
  const edges = useMemo(() => {
    const ids = new Set(nodes.map((n) => n.id));
    return (data?.edges || []).filter((e) => ids.has(e.source) && ids.has(e.target));
  }, [data, nodes]);
  const pos = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const map = new Map(pos.map((p) => [p.id, p]));
  const docs = [...new Set(nodes.map((n) => n.docTitle))];
  const hue = (t) => (docs.indexOf(t) * 67 + 200) % 360;

  if (!nodes.length) return <div className="state-box empty">No relationships to display.</div>;
  return (
    <figure className="graph glass">
      <svg viewBox="0 0 760 460" role="img" aria-label="Clause relationship graph">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="16" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L10,5 L0,10 z" fill="var(--text-muted)" />
          </marker>
        </defs>
        {edges.map((e, i) => {
          const a = map.get(e.source), b = map.get(e.target);
          return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={EDGE_COLORS[e.type] || 'var(--text-muted)'} strokeWidth="1.5" opacity="0.7" markerEnd="url(#arrow)"><title>{e.type}</title></line>;
        })}
        {nodes.map((nd) => {
          const p = map.get(nd.id);
          return (
            <g key={nd.id} className="graph-node" transform={`translate(${p.x},${p.y})`} onClick={() => onNodeClick?.(nd)}>
              <circle r="8" fill={`hsl(${hue(nd.docTitle)} 70% 60%)`} />
              <text x="11" y="4">{String(nd.label || '').slice(0, 22)}</text>
              <title>{`${nd.docTitle || ''} — ${nd.label}`}</title>
            </g>
          );
        })}
      </svg>
      <figcaption className="legend">
        {Object.entries(EDGE_COLORS).map(([k, c]) => (
          <span key={k}><i style={{ background: c }} />{k}</span>
        ))}
      </figcaption>
    </figure>
  );
}

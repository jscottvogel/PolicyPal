import { useApi, AsyncView, Chip, fmtDate } from '../ui';

const ClauseLine = ({ e }) => (
  <li>
    <span className="mono small muted">{e.num || e.eid}</span> {e.heading || e.text || e.eid}
    <div className="small muted">{e.title}{e.selfClauseId ? '' : ''}</div>
  </li>
);

function Bucket({ title, items, risk, empty = 'None', children }) {
  return (
    <div className={`impact-card ${risk ? 'risk' : ''}`}>
      <h3><span>{title}</span><Chip tone={risk ? 'red' : items.length ? 'indigo' : 'slate'}>{items.length}</Chip></h3>
      {items.length ? <ul>{children}</ul> : <p className="small muted">{empty}</p>}
    </div>
  );
}

/**
 * Per-policy impact: what depends on this version (or a single clause) and what would be lost if it changed.
 * Replaces the corpus graph. Used in the Library document view, the Policies workspace and review detail.
 */
export function ImpactPanel({ versionId, clauseId, clauseLabel, onClearClause }) {
  const state = useApi('library.impact', { versionId, clauseId: clauseId || undefined }, { skip: !versionId });
  return (
    <div className="panel glass">
      <div className="editor-head">
        <h2 className="panel-title">Impact {clauseId ? <span className="small muted">— clause {clauseLabel || ''}</span> : <span className="small muted">— whole version</span>}</h2>
        {clauseId && onClearClause && <button type="button" id="impact-clear" className="btn btn-ghost btn-sm" onClick={onClearClause}>Whole version</button>}
      </div>
      <AsyncView state={state} emptyTitle="No impact data">
        {(d) => {
          const out = d.references.filter((e) => e.outbound);
          const inn = d.references.filter((e) => !e.outbound);
          const atRisk = d.controls.filter((c) => c.soleCoverage);
          return (
            <div className="impact-grid">
              <Bucket title="References (outbound)" items={out}>{out.map((e) => <ClauseLine key={e.clauseId + 'o'} e={e} />)}</Bucket>
              <Bucket title="Referenced by (this policy)" items={inn}>{inn.map((e) => <ClauseLine key={e.clauseId + 'i'} e={e} />)}</Bucket>
              <Bucket title="Exceptions" items={d.exceptions}>{d.exceptions.map((e) => <li key={e.clauseId + e.outbound}><Chip tone={e.outbound ? 'amber' : 'violet'}>{e.outbound ? 'is exception to' : 'has exception'}</Chip> <span className="mono small">{e.num || e.eid}</span> {e.heading || e.text}<div className="small muted">{e.title}</div></li>)}</Bucket>
              <Bucket title="Cited by other policies" items={d.citedBy} risk={d.citedBy.length > 0}>{d.citedBy.map((e) => <ClauseLine key={e.clauseId + 'c'} e={e} />)}</Bucket>
              <Bucket title="Coverage at risk" items={atRisk} risk={atRisk.length > 0} empty="Every mapped control is also covered elsewhere">
                {atRisk.map((c) => <li key={c.controlId}><Chip tone="red">{c.framework}</Chip> <span className="mono">{c.ref}</span> {c.title}<div className="small muted">only via {c.viaEids.join(', ')}</div></li>)}
              </Bucket>
              <Bucket title="Mapped controls" items={d.controls} empty="No controls mapped">
                {d.controls.slice(0, 40).map((c) => <li key={c.controlId}><Chip tone={c.soleCoverage ? 'red' : 'teal'}>{c.framework}</Chip> <span className="mono">{c.ref}</span> {c.title} <span className="small muted">({c.totalMappings} clause{c.totalMappings === 1 ? '' : 's'})</span></li>)}
              </Bucket>
              <Bucket title="Supersedes lineage" items={[...d.supersedes, ...d.versions]} empty="First version">
                {d.versions.map((v) => <li key={v.id}><Chip tone={v.status === 'published' ? 'green' : 'slate'}>{v.status}</Chip> v{v.versionLabel} <span className="small muted">{fmtDate(v.effectiveFrom || v.createdAt)}{v.effectiveTo ? ` → ${fmtDate(v.effectiveTo)}` : ''}</span></li>)}
                {d.supersedes.map((e) => <li key={e.clauseId + 's'}><Chip tone="indigo">{e.outbound ? 'supersedes' : 'superseded by'}</Chip> <span className="mono small">{e.eid}</span> {e.heading || e.text}<div className="small muted">{e.title}</div></li>)}
              </Bucket>
            </div>
          );
        }}
      </AsyncView>
    </div>
  );
}

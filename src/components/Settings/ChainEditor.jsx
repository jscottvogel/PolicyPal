import { useState } from 'react';

const KINDS = { areas: 'Area reviewers', roles: 'Named roles', owner: 'Policy owner' };

/** Editable list of chain stages: [{ name, kind, roles?, quorum }]. */
export function ChainEditor({ value, onChange, idPrefix = 'chain' }) {
  const stages = value || [];
  const set = (i, patch) => onChange(stages.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i, d) => { const a = [...stages]; const [x] = a.splice(i, 1); a.splice(i + d, 0, x); onChange(a); };
  return (
    <div className="chain-editor">
      {stages.map((s, i) => (
        <div key={i} className="chain-stage-row">
          <span className="stage-dot" aria-hidden="true">{i + 1}</span>
          <input id={`${idPrefix}-name-${i}`} value={s.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="Stage name" aria-label="Stage name" />
          <select id={`${idPrefix}-kind-${i}`} value={s.kind} onChange={(e) => set(i, { kind: e.target.value, roles: e.target.value === 'roles' ? s.roles || [] : undefined })} aria-label="Stage kind">
            {Object.entries(KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          {s.kind === 'roles' && (
            <input id={`${idPrefix}-roles-${i}`} value={(s.roles || []).join(', ')} onChange={(e) => set(i, { roles: e.target.value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean) })} placeholder="legal, ciso" aria-label="Roles" />
          )}
          <select id={`${idPrefix}-quorum-${i}`} value={s.quorum} onChange={(e) => set(i, { quorum: e.target.value })} aria-label="Quorum">
            <option value="all">All must approve</option>
            <option value="any">Any one approves</option>
          </select>
          <div className="chain-stage-actions">
            <button type="button" className="btn btn-ghost btn-sm" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={i === stages.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</button>
            <button type="button" className="btn btn-ghost btn-sm danger" onClick={() => onChange(stages.filter((_, j) => j !== i))} aria-label="Remove stage">✕</button>
          </div>
        </div>
      ))}
      <button type="button" id={`${idPrefix}-add`} className="btn btn-secondary btn-sm" onClick={() => onChange([...stages, { name: 'New stage', kind: 'owner', quorum: 'any' }])}>＋ Add stage</button>
    </div>
  );
}

export function useChainDraft(initial) {
  const [stages, setStages] = useState(() => (initial || []).map((s) => ({ ...s })));
  return [stages, setStages];
}

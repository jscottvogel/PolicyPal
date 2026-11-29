import { useEffect, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { downloadText } from '../../lib/pmToMarkdown';
import { useApi, PageHeader, AsyncView, Chip, Loading, ErrorBox, Empty } from '../ui';
import ControlDrawer from './ControlDrawer';
import { useHashParam, clearHashParam } from '../../lib/hashParams';

const PAGE = 100;

/** Paged control list with family + coverage filters; clicking a row opens the ControlDrawer. */
export function ControlsTable({ frameworkKey, families = [], gapCount }) {
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [family, setFamily] = useState('');
  const [status, setStatus] = useState('all');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState(null);
  useEffect(() => { const t = setTimeout(() => setDebounced(search), 300); return () => clearTimeout(t); }, [search]);
  useEffect(() => { setOffset(0); }, [frameworkKey, debounced, family, status]);
  useEffect(() => { setFamily(''); }, [frameworkKey]);
  const rows = useApi('governance.listControls', { frameworkKey, search: debounced || undefined, family: family || undefined, status, limit: PAGE, offset }, { skip: !frameworkKey });
  const total = rows.data?.[0]?.totalCount ?? 0;
  const end = Math.min(offset + PAGE, total);
  return (
    <div className="panel glass">
      <h2 className="panel-title">Controls {gapCount != null && <Chip tone="red">{gapCount} gaps</Chip>}</h2>
      <div className="toolbar wrap">
        <div className="segmented" role="tablist">
          {[['all', 'All'], ['covered', 'Covered'], ['gaps', 'Gaps']].map(([k, l]) => (
            <button type="button" role="tab" key={k} id={`controls-status-${k}`} aria-selected={status === k} className={status === k ? 'active' : ''} onClick={() => setStatus(k)}>{l}</button>
          ))}
        </div>
        <select id="controls-family" value={family} onChange={(e) => setFamily(e.target.value)}>
          <option value="">All families / domains</option>
          {families.map((f) => <option key={f.family} value={f.family}>{f.family} ({f.covered}/{f.total})</option>)}
        </select>
        <input id="controls-search" type="search" className="search" placeholder="Search controls…" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <AsyncView state={rows} emptyTitle="No controls match">
        {(list) => (
          <div className="table-scroll">
            <table className="table hover">
              <thead><tr><th>Ref</th><th>Title</th><th>Family</th><th>Coverage</th></tr></thead>
              <tbody>{list.map((c) => (
                <tr key={c.id} id={`control-${c.id}`} tabIndex={0} style={{ cursor: 'pointer' }} onClick={() => setOpen(c.id)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(c.id); }}>
                  <td className="mono">{c.ref}</td><td>{c.title}</td><td className="muted">{c.family}</td>
                  <td>{c.coverageType === 'direct' ? <Chip tone="green">approved · {c.mappedClauseCount} clause{c.mappedClauseCount === 1 ? '' : 's'}</Chip>
                    : c.coverageType === 'indicative' ? <Chip tone="teal" title="indicative — needs validation">indicative via {(c.coveredVia || []).slice(0, 3).join(', ')}{(c.coveredVia || []).length > 3 ? '…' : ''}</Chip>
                    : <Chip tone="slate">gap</Chip>}
                    {c.proposedCount > 0 && <Chip tone="amber">{c.proposedCount} proposed</Chip>}
                    {c.needsRevalidationCount > 0 && <Chip tone="red">{c.needsRevalidationCount} needs revalidation</Chip>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </AsyncView>
      <div className="toolbar">
        <span className="small muted" id="controls-range">{total ? `${offset + 1}–${end} of ${total}` : '0 controls'}</span>
        <span style={{ flex: 1 }} />
        <button type="button" id="controls-prev" className="btn btn-ghost btn-sm" disabled={offset === 0 || rows.loading} onClick={() => setOffset(Math.max(0, offset - PAGE))}>← Prev</button>
        <button type="button" id="controls-next" className="btn btn-ghost btn-sm" disabled={end >= total || rows.loading} onClick={() => setOffset(offset + PAGE)}>Next →</button>
      </div>
      {open && <ControlDrawer controlId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function Donut({ covered = 0, total = 0, size = 160 }) {
  const pct = total ? covered / total : 0;
  const r = 60, c = 2 * Math.PI * r;
  const tone = pct >= 0.75 ? 'var(--green)' : pct >= 0.4 ? 'var(--amber)' : 'var(--red)';
  return (
    <svg width={size} height={size} viewBox="0 0 160 160" role="img" aria-label={`Coverage ${Math.round(pct * 100)}%`} className="donut">
      <circle cx="80" cy="80" r={r} fill="none" stroke="var(--surface-3)" strokeWidth="16" />
      <circle cx="80" cy="80" r={r} fill="none" stroke={tone} strokeWidth="16" strokeLinecap="round" strokeDasharray={`${c * pct} ${c}`} transform="rotate(-90 80 80)" className="donut-arc" />
      <text x="80" y="78" textAnchor="middle" className="donut-pct">{Math.round(pct * 100)}%</text>
      <text x="80" y="100" textAnchor="middle" className="donut-sub">{covered}/{total} controls</text>
    </svg>
  );
}

function MapPanel({ frameworkKey }) {
  const docs = useApi('library.listDocuments', {});
  const [docId, setDocId] = useState('');
  const [clauseId, setClauseId] = useState('');
  const doc = (docs.data || []).find((d) => d.id === docId);
  const tree = useApi('library.getVersionTree', { versionId: doc?.currentVersion?.id }, { skip: !doc?.currentVersion?.id });
  const sugg = useApi('governance.suggestMappings', { clauseId }, { skip: !clauseId });
  const [msg, setMsg] = useState('');

  const map = async (s) => {
    setMsg('');
    try {
      await mutate('governance.mapClause', { clauseId, controlId: s.controlId, rationale: `Suggested (score ${Number(s.score || 0).toFixed(2)})` });
      setMsg(`Mapped to ${s.ref}`);
      tree.reload();
    } catch (e) {
      setMsg(`Error: ${e.message}`);
    }
  };

  return (
    <div className="panel glass">
      <h2 className="panel-title">Map clause → control</h2>
      <div className="toolbar wrap">
        <select id="map-doc" value={docId} onChange={(e) => { setDocId(e.target.value); setClauseId(''); }}>
          <option value="">{docs.error ? 'Documents unavailable' : 'Select document…'}</option>
          {(docs.data || []).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
        </select>
        <select id="map-clause" value={clauseId} onChange={(e) => setClauseId(e.target.value)} disabled={!tree.data}>
          <option value="">Select clause…</option>
          {(tree.data?.clauses || []).map((c) => <option key={c.clauseId} value={c.clauseId}>{c.num || c.eid} {c.heading || (c.text || '').slice(0, 60)}</option>)}
        </select>
      </div>
      {msg && <div className={`banner ${msg.startsWith('Error') ? 'banner-red' : 'banner-green'}`}>{msg}</div>}
      {clauseId && (
        <AsyncView state={sugg} emptyTitle="No suggestions">
          {(rows) => (
            <table className="table">
              <thead><tr><th>Control</th><th>Title</th><th>Framework</th><th>Score</th><th /></tr></thead>
              <tbody>
                {rows.filter((s) => !frameworkKey || !s.framework || s.framework === frameworkKey || true).map((s) => (
                  <tr key={s.controlId}>
                    <td className="mono">{s.ref}</td><td>{s.title}</td><td><Chip tone="teal">{s.framework}</Chip></td>
                    <td><span className="meter wide"><span style={{ width: `${Math.min(100, Math.round((s.score || 0) * 100))}%` }} /></span></td>
                    <td><button type="button" id={`map-${s.controlId}`} className="btn btn-secondary btn-sm" onClick={() => map(s)}>Map</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </AsyncView>
      )}
    </div>
  );
}

/** Admin queue: proposed mappings must be approved by someone other than the proposer before they count. */
function MappingReviewQueue({ onChange }) {
  const [tab, setTab] = useState('proposed');
  const list = useApi('governance.listProposedMappings', { status: tab === 'stale' ? 'needs_revalidation' : undefined, limit: 50 });
  const [msg, setMsg] = useState('');
  const act = async (m, kind) => {
    setMsg('');
    try {
      await mutate(kind === 'approve' ? 'governance.approveMapping' : 'governance.rejectMapping', { clauseId: m.clauseId, controlId: m.controlId });
      setMsg(`${kind === 'approve' ? 'Approved' : 'Rejected'} ${m.controlRef}`);
      list.reload(); onChange?.();
    } catch (e) { setMsg(`Error: ${e.message}`); }
  };
  if (list.error && /forbidden|admin/i.test(list.error.message || '')) return null;
  return (
    <div className="panel glass" id="mapping-review-queue">
      <h2 className="panel-title">Mapping review queue {list.data?.[0]?.totalCount ? <Chip tone="amber">{list.data[0].totalCount}</Chip> : null}</h2>
      <div className="segmented" role="tablist">
        {[['proposed', 'Proposed'], ['stale', 'Needs revalidation']].map(([k, l]) => (
          <button type="button" role="tab" key={k} id={`queue-${k}`} aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {msg && <div className={`banner ${msg.startsWith('Error') ? 'banner-red' : 'banner-green'}`}>{msg}</div>}
      <AsyncView state={list} emptyTitle="Nothing awaiting review" emptyIcon="✓">
        {(rows) => (
          <div className="table-scroll"><table className="table">
            <thead><tr><th>Control</th><th>Clause</th><th>Method</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((m) => (
              <tr key={`${m.clauseId}:${m.controlId}`}>
                <td><span className="mono">{m.controlRef}</span> <span className="muted small">{m.frameworkKey}</span><div className="small">{m.controlTitle}</div></td>
                <td><div className="small">{m.docTitle} · {m.eid}</div><div className="muted small">{(m.heading ? `${m.heading}: ` : '') + (m.text || '').slice(0, 140)}</div></td>
                <td><Chip tone="slate">{m.method}</Chip></td>
                <td><Chip tone={m.status === 'proposed' ? 'amber' : 'red'}>{m.status === 'needs_revalidation' ? 'needs revalidation' : m.status}</Chip></td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button type="button" id={`approve-${m.clauseId}-${m.controlId}`} className="btn btn-secondary btn-sm" disabled={m.ownProposal} title={m.ownProposal ? 'You proposed this mapping' : ''} onClick={() => act(m, 'approve')}>Approve</button>{' '}
                  <button type="button" id={`reject-${m.clauseId}-${m.controlId}`} className="btn btn-ghost btn-sm" disabled={m.ownProposal} onClick={() => act(m, 'reject')}>Reject</button>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </AsyncView>
    </div>
  );
}

export function ComplianceView() {
  const fws = useApi('governance.listFrameworks', {});
  const [fw, setFw] = useState('');
  useEffect(() => { if (!fw && fws.data?.length) setFw(fws.data[0].key); }, [fws.data, fw]);
  const cov = useApi('governance.coverage', { frameworkKey: fw }, { skip: !fw });
  const [exporting, setExporting] = useState(false);
  // Deep link from notifications: #compliance?control=<id> opens the drawer regardless of framework/page.
  const deepControl = useHashParam('control');

  const exportOscal = async () => {
    setExporting(true);
    try {
      const { json } = await callApi('governance.exportOscal', { frameworkKey: fw });
      downloadText(`policypal-${fw}-oscal.json`, typeof json === 'string' ? json : JSON.stringify(json, null, 2), 'application/json');
    } catch (e) {
      alert(`Export failed: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="fade-in">
      <PageHeader title="Compliance" subtitle="Policy coverage (documented policy, not implementation) across SCF, NIST and other frameworks">
        <select id="framework-picker" value={fw} onChange={(e) => setFw(e.target.value)} disabled={!fws.data?.length}>
          {!fws.data?.length && <option value="">No frameworks</option>}
          {(fws.data || []).map((f) => <option key={f.id} value={f.key}>{f.name} {f.version ? `(${f.version})` : ''}</option>)}
        </select>
        <button type="button" id="export-oscal" className="btn btn-secondary" disabled={!fw || exporting} onClick={exportOscal}>{exporting ? 'Exporting…' : '⇩ Export OSCAL'}</button>
      </PageHeader>
      {fws.loading ? <Loading /> : fws.error ? <ErrorBox error={fws.error} onRetry={fws.reload} /> : !fws.data?.length ? <Empty icon="🛡" title="No frameworks loaded">Import an OSCAL catalog to begin.</Empty> : (
        <>
          <div className="grid-2">
            <div className="panel glass center-col">
              <h2 className="panel-title">Coverage</h2>
              {cov.loading ? <Loading /> : cov.error ? <ErrorBox error={cov.error} onRetry={cov.reload} /> : cov.data && (
                <>
                  {cov.data.catalogComplete === false
                    ? <div className="center-col"><div className="donut-pct">{cov.data.covered}/{cov.data.total}</div><Chip tone="amber">partial catalog — no %</Chip></div>
                    : <Donut covered={cov.data.covered} total={cov.data.total} />}
                  <div className="small muted">Direct (approved, in force) policy coverage</div>
                  {cov.data.indicative > 0 && <div className="small"><Chip tone="teal">+{cov.data.indicative} indicative — needs validation</Chip></div>}
                  {cov.data.needsRevalidation > 0 && <Chip tone="red">{cov.data.needsRevalidation} needs revalidation</Chip>}
                </>
              )}
            </div>
            <div className="panel glass">
              <h2 className="panel-title">By family</h2>
              <ul className="bars">
                {(cov.data?.families || []).map((f) => {
                  const p = f.total ? f.covered / f.total : 0;
                  return (
                    <li key={f.family}>
                      <span className="bar-label">{f.family}</span>
                      <span className="bar"><span style={{ width: `${p * 100}%` }} className={p >= 0.75 ? 'g' : p >= 0.4 ? 'a' : 'r'} /></span>
                      <span className="bar-val mono">{f.covered}/{f.total}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
          <ControlsTable frameworkKey={fw} families={cov.data?.families || []} gapCount={cov.data ? (cov.data.total - cov.data.covered) : null} />
          <MappingReviewQueue onChange={cov.reload} />
          <MapPanel frameworkKey={fw} />
        </>
      )}
      {deepControl && <ControlDrawer controlId={deepControl} onClose={() => clearHashParam('control')} />}
    </section>
  );
}

export default ComplianceView;

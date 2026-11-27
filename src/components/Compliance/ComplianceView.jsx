import { useEffect, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { downloadText } from '../../lib/pmToMarkdown';
import { useApi, PageHeader, AsyncView, Chip, Loading, ErrorBox, Empty } from '../ui';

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

export function ComplianceView() {
  const fws = useApi('governance.listFrameworks', {});
  const [fw, setFw] = useState('');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => { const t = setTimeout(() => setDebounced(search), 300); return () => clearTimeout(t); }, [search]);
  useEffect(() => { if (!fw && fws.data?.length) setFw(fws.data[0].key); }, [fws.data, fw]);
  const cov = useApi('governance.coverage', { frameworkKey: fw }, { skip: !fw });
  const controls = useApi('governance.listControls', { frameworkKey: fw, search: debounced || undefined, limit: 100 }, { skip: !fw });
  const [exporting, setExporting] = useState(false);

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
      <PageHeader title="Compliance" subtitle="Control coverage across SCF, NIST and other frameworks">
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
              {cov.loading ? <Loading /> : cov.error ? <ErrorBox error={cov.error} onRetry={cov.reload} /> : cov.data && <Donut covered={cov.data.covered} total={cov.data.total} />}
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
          <div className="grid-2">
            <div className="panel glass">
              <h2 className="panel-title">Gaps <Chip tone="red">{cov.data?.gaps?.length ?? 0}</Chip></h2>
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>Control</th><th>Title</th></tr></thead>
                  <tbody>{(cov.data?.gaps || []).slice(0, 200).map((g) => <tr key={g.ref}><td className="mono">{g.ref}</td><td>{g.title}</td></tr>)}</tbody>
                </table>
              </div>
            </div>
            <div className="panel glass">
              <h2 className="panel-title">Controls</h2>
              <input id="controls-search" type="search" className="search" placeholder="Search controls…" value={search} onChange={(e) => setSearch(e.target.value)} />
              <AsyncView state={controls} emptyTitle="No controls match">
                {(rows) => (
                  <div className="table-scroll">
                    <table className="table">
                      <thead><tr><th>Ref</th><th>Title</th><th>Family</th><th>Clauses</th></tr></thead>
                      <tbody>{rows.map((c) => (
                        <tr key={c.id}><td className="mono">{c.ref}</td><td>{c.title}</td><td className="muted">{c.family}</td>
                          <td><Chip tone={c.mappedClauseCount > 0 ? 'green' : 'slate'}>{c.mappedClauseCount ?? 0}</Chip></td></tr>
                      ))}</tbody>
                    </table>
                  </div>
                )}
              </AsyncView>
            </div>
          </div>
          <MapPanel frameworkKey={fw} />
        </>
      )}
    </section>
  );
}

export default ComplianceView;

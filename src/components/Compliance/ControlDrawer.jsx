import { useEffect, useState } from 'react';
import { callApi } from '../../lib/api';
import { useApi, Loading, ErrorBox } from '../ui';
import { ImplementationTab, EvidenceTab, TestsTab } from './ControlGovernance';

const TABS = [['policy', 'Policy'], ['implementation', 'Implementation'], ['evidence', 'Evidence'], ['tests', 'Tests']];

const SOURCE_LABEL = {
  ecfr: 'eCFR (public domain)',
  'eur-lex': 'EUR-Lex',
  'licensed-upload': 'Licensed copy',
  oscal: 'OSCAL',
  scf: 'SCF',
  stub: 'Stub — no text yet',
};

const S = {
  backdrop: { position: 'fixed', inset: 0, background: 'rgba(5,8,20,0.55)', backdropFilter: 'blur(3px)', zIndex: 900 },
  drawer: {
    position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(560px, 100vw)', zIndex: 901, overflowY: 'auto',
    padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 16,
    animation: 'controlDrawerIn 220ms ease-out', borderLeft: '1px solid rgba(255,255,255,0.08)',
  },
  head: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  badge: (stub) => ({
    display: 'inline-block', fontSize: 11, padding: '2px 8px', borderRadius: 999, marginRight: 6,
    background: stub ? 'rgba(245,158,11,0.15)' : 'rgba(99,102,241,0.18)', color: stub ? '#f5b544' : '#a5b4fc',
  }),
  text: { whiteSpace: 'pre-wrap', lineHeight: 1.55, fontSize: 14, margin: 0 },
  list: { listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 },
  item: { padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.04)' },
};

export default function ControlDrawer({ controlId, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [currentId, setCurrentId] = useState(controlId);
  const [tab, setTab] = useState('policy');
  const gov = useApi('implementation.get', { controlId: currentId }, { skip: !currentId || tab === 'policy' });
  const GovTab = { implementation: ImplementationTab, evidence: EvidenceTab, tests: TestsTab }[tab];

  useEffect(() => setCurrentId(controlId), [controlId]);

  useEffect(() => {
    if (!currentId) return undefined;
    let live = true;
    setData(null); setError(null);
    callApi('controls.get', { controlId: currentId })
      .then((d) => live && setData(d))
      .catch((e) => live && setError(e?.message || String(e)));
    return () => { live = false; };
  }, [currentId]);

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!controlId) return null;
  const c = data?.control;

  return (
    <>
      <style>{'@keyframes controlDrawerIn{from{transform:translateX(40px);opacity:0}to{transform:none;opacity:1}}'}</style>
      <div style={S.backdrop} onClick={onClose} data-testid="control-drawer-backdrop" />
      <aside id="control-drawer" className="panel glass" style={S.drawer} role="dialog" aria-modal="true" aria-labelledby="control-drawer-title">
        <div style={S.head}>
          <div>
            {data && <div className="muted mono" style={{ fontSize: 12 }}>{data.framework.name}{data.framework.version ? ` · ${data.framework.version}` : ''}</div>}
            <h2 id="control-drawer-title" style={{ margin: '4px 0 0', fontSize: 18 }}>
              {c ? <><span className="mono">{c.ref}</span> {c.title !== c.ref ? c.title : ''}</> : 'Loading control…'}
            </h2>
          </div>
          <button id="control-drawer-close" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {error && <div role="alert" style={{ color: '#f87171' }}>{error}</div>}

        <div className="segmented small" role="tablist">
          {TABS.map(([k, l]) => <button key={k} type="button" role="tab" id={`control-tab-${k}`} aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>)}
        </div>

        {GovTab && (gov.error ? <ErrorBox error={gov.error} onRetry={gov.reload} /> : !gov.data ? <Loading />
          : <GovTab key={gov.data.control?.id} controlId={gov.data.control?.id || currentId} data={gov.data} reload={gov.reload} />)}

        {c && tab === 'policy' && (
          <>
            <div>
              <span style={S.badge(c.stub)}>{SOURCE_LABEL[c.source] || c.source}</span>
              {c.family && <span className="muted" style={{ fontSize: 12 }}>{c.family}</span>}
            </div>
            <section>
              <h3 className="panel-title">Statement</h3>
              {c.description ? <p style={S.text}>{c.description}</p> : <p className="muted">No control text loaded for this control yet.</p>}
              {c.textFrom && <p className="muted" style={{ fontSize: 12 }}>Text inherited from parent provision {c.textFrom}.</p>}
              <p className="muted" style={{ fontSize: 12 }}>
                {c.retrieved && <>Retrieved {c.retrieved}. </>}
                {c.url && <a href={c.url} target="_blank" rel="noreferrer">Source</a>}
                {c.attribution && <> · {c.attribution}</>}
                {c.licenseNote && <> · {c.licenseNote}</>}
              </p>
            </section>

            <section>
              <h3 className="panel-title">Crosswalks ({data.crosswalks.length})</h3>
              {data.crosswalks.length ? (
                <ul style={S.list}>
                  {data.crosswalks.map((x) => (
                    <li key={x.controlId} style={{ ...S.item, cursor: 'pointer' }} onClick={() => setCurrentId(x.controlId)}>
                      <span className="mono" style={{ fontSize: 12 }}>{x.framework}</span>{' '}
                      <strong className="mono">{x.ref}</strong> {x.title !== x.ref ? x.title : ''}
                      {x.stub && <span style={{ ...S.badge(true), marginLeft: 6 }}>stub</span>}
                      {x.via && <span className="muted" style={{ fontSize: 11 }}> via {x.via}</span>}
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">No crosswalks.</p>}
            </section>

            <section>
              <h3 className="panel-title">Mapped policy clauses ({data.mappedClauses.length})</h3>
              {data.mappedClauses.length ? (
                <ul style={S.list}>
                  {data.mappedClauses.map((m) => (
                    <li key={m.clauseId} style={S.item}>
                      <div><strong>{m.docTitle}</strong> <span className="mono muted" style={{ fontSize: 11 }}>{m.eid}</span></div>
                      {m.heading && <div>{m.heading}</div>}
                      {m.text && <div className="muted" style={{ fontSize: 13 }}>{m.text.length > 280 ? `${m.text.slice(0, 280)}…` : m.text}</div>}
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">No policy clauses mapped to this control.</p>}
            </section>
          </>
        )}
      </aside>
    </>
  );
}

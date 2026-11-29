import { lazy, Suspense, useState } from 'react';
import { callApi } from '../../lib/api';
import { downloadText } from '../../lib/pmToMarkdown';
import { useAuth } from '../../context/AuthContext';
import { useApi, PageHeader, AsyncView, Chip, Drawer, Loading, ErrorBox, Empty, fmtDate, today } from '../ui';
import { ImpactPanel } from './ImpactPanel';
import { ImportMarkdownModal } from './ImportMarkdownModal';
import { RequestExceptionModal, PolicyHistory, ReviewPanel, DocExceptions } from '../Governance/PolicyGovernance';

const UploadInterface = lazy(() => import('../Upload/UploadInterface').then((m) => ({ default: m.UploadInterface })));

const MODALITY_TONE = { obligation: 'indigo', must: 'indigo', shall: 'indigo', prohibition: 'red', must_not: 'red', permission: 'green', may: 'green', definition: 'violet', exception: 'amber' };

export function ClauseTree({ clauses, onSelect }) {
  if (!clauses?.length) return <Empty icon="§" title="No clauses">This version has no parsed clauses.</Empty>;
  const sorted = [...clauses].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || 0);
  const byParent = new Map();
  for (const c of sorted) {
    const k = c.parentClauseId || 'root';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(c);
  }
  for (const arr of byParent.values()) arr.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  const ids = new Set(clauses.map((c) => c.clauseId));
  const roots = clauses.filter((c) => !c.parentClauseId || !ids.has(c.parentClauseId)).sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));

  const render = (c) => (
    <li key={c.clauseId}>
      <button type="button" id={`clause-${c.clauseId}`} className="clause-row" onClick={() => onSelect(c)}>
        <span className="clause-num mono">{c.num || c.eid}</span>
        <span className="clause-body">
          {c.heading && <strong>{c.heading} </strong>}
          <span className="muted">{(c.text || '').slice(0, 180)}{(c.text || '').length > 180 ? '…' : ''}</span>
        </span>
        <span className="clause-tags">
          {c.modality && <Chip tone={MODALITY_TONE[String(c.modality).toLowerCase()] || 'slate'}>{c.modality}</Chip>}
          {(c.controls || []).slice(0, 3).map((k) => <Chip key={k.framework + k.ref} tone="teal" title={k.framework}>{k.ref}</Chip>)}
          {(c.edges || []).length > 0 && <Chip tone="violet">{c.edges.length} link{c.edges.length > 1 ? 's' : ''}</Chip>}
        </span>
      </button>
      {byParent.get(c.clauseId)?.length > 0 && <ul className="clause-children">{byParent.get(c.clauseId).map(render)}</ul>}
    </li>
  );
  return <ul className="clause-tree">{roots.map(render)}</ul>;
}

function ClauseDrawer({ clause, onClose, onJump }) {
  const hist = useApi('library.getClauseHistory', { clauseId: clause?.clauseId }, { skip: !clause });
  return (
    <Drawer open={!!clause} onClose={onClose} title={clause ? `${clause.num || clause.eid || 'Clause'} ${clause.heading || ''}` : ''} id="clause-drawer">
      {clause && (
        <>
          <p className="clause-full">{clause.text}</p>
          <div className="tag-row">
            {clause.modality && <Chip tone={MODALITY_TONE[String(clause.modality).toLowerCase()]}>{clause.modality}</Chip>}
            {clause.nodeType && <Chip>{clause.nodeType}</Chip>}
            <span className="mono small muted">{clause.eid}</span>
          </div>
          {clause.applicability && Object.keys(clause.applicability).length > 0 && (
            <><h3>Applicability</h3><pre className="code">{JSON.stringify(clause.applicability, null, 2)}</pre></>
          )}
          {(clause.controls || []).length > 0 && (
            <><h3>Mapped controls</h3><div className="tag-row">{clause.controls.map((k) => <Chip key={k.framework + k.ref} tone="teal">{k.framework}: {k.ref}</Chip>)}</div></>
          )}
          {(clause.edges || []).length > 0 && (
            <><h3>Relationships</h3>
              <ul className="plain">{clause.edges.map((e, i) => (
                <li key={i}><Chip tone="violet">{e.type}</Chip>{' '}
                  <button type="button" id={`edge-${i}`} className="link" onClick={() => onJump(e.dstClauseId)}>{e.dstEid || e.dstClauseId}</button>
                </li>))}
              </ul></>
          )}
          <h3>Version history</h3>
          <AsyncView state={hist} emptyTitle="No history">
            {(rows) => (
              <ol className="timeline">
                {rows.map((h) => (
                  <li key={h.clauseVersionId}>
                    <div className="tl-head"><strong>v{h.versionLabel}</strong> <Chip>{h.status}</Chip> <span className="muted small">{fmtDate(h.effectiveFrom)} → {h.effectiveTo ? fmtDate(h.effectiveTo) : 'present'}</span></div>
                    <p className="small">{h.text}</p>
                  </li>
                ))}
              </ol>
            )}
          </AsyncView>
        </>
      )}
    </Drawer>
  );
}

export function DocumentView({ doc, onBack, simple = false, backLabel = '← Library' }) {
  const detail = useApi('library.getDocument', { documentId: doc.id });
  const [versionId, setVersionId] = useState(doc.currentVersion?.id || null);
  const [asOf, setAsOf] = useState('');
  const [mode, setMode] = useState('tree');
  const [selected, setSelected] = useState(null);
  const effectiveVersion = versionId || detail.data?.versions?.[0]?.id;
  const tree = useApi('library.getVersionTree', { versionId: effectiveVersion }, { skip: !effectiveVersion || !!asOf || mode !== 'tree' });
  const asOfState = useApi('library.clausesAsOf', { documentId: doc.id, asOf }, { skip: !asOf || mode !== 'tree' });
  const [impactClause, setImpactClause] = useState(null);
  const [exporting, setExporting] = useState(false);
  const clausesState = asOf ? asOfState : { ...tree, data: tree.data?.clauses ?? (tree.data ? [] : null) };
  const allClauses = clausesState.data || [];
  const { isAdmin } = useAuth();
  const [section, setSection] = useState('content');
  const [excOpen, setExcOpen] = useState(false);
  const SECTIONS = [['content', 'Content'], ['history', 'History'], isAdmin && ['review', 'Review'], isAdmin && ['exceptions', 'Exceptions']].filter(Boolean);

  const exportAkn = async () => {
    setExporting(true);
    try {
      const { xml } = await callApi('library.exportAkn', { versionId: effectiveVersion });
      downloadText(`${doc.slug || doc.title}.akn.xml`, xml, 'application/xml');
    } catch (e) {
      alert(`Export failed: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  const versions = (detail.data?.versions || []).filter((v) => !simple || v.status === 'published' || v.status === 'retired');
  return (
    <section className="doc-view fade-in">
      <PageHeader title={doc.title} subtitle={[doc.department, (doc.jurisdictions || []).join(', ')].filter(Boolean).join(' · ') || 'Policy document'}>
        <button type="button" id="doc-back" className="btn btn-ghost" onClick={onBack}>{backLabel}</button>
        {!simple && <button type="button" id="doc-export-akn" className="btn btn-secondary" onClick={exportAkn} disabled={!effectiveVersion || exporting}>{exporting ? 'Exporting…' : '⇩ Export Akoma Ntoso'}</button>}
        <button type="button" id="doc-request-exception" className="btn btn-secondary" onClick={() => setExcOpen(true)}>🛂 Request exception</button>
      </PageHeader>
      <RequestExceptionModal open={excOpen} doc={doc} clauses={allClauses} onClose={() => setExcOpen(false)} />
      {!isAdmin && <ReviewPanel doc={doc} quiet />}
      <div className="toolbar"><div className="segmented" role="tablist">
        {SECTIONS.map(([k, l]) => <button key={k} type="button" role="tab" id={`doc-section-${k}`} aria-selected={section === k} className={section === k ? 'active' : ''} onClick={() => setSection(k)}>{l}</button>)}
      </div></div>
      {section === 'history' && <PolicyHistory doc={doc} />}
      {section === 'review' && <ReviewPanel doc={doc} />}
      {section === 'exceptions' && <DocExceptions doc={doc} />}
      {section === 'content' && <>

      <div className="panel glass">
        <h2 className="panel-title">Version timeline</h2>
        {detail.loading ? <Loading /> : detail.error ? <ErrorBox error={detail.error} onRetry={detail.reload} /> : versions.length === 0 ? <p className="muted">No versions.</p> : (
          <ol className="version-timeline">
            {versions.map((v) => (
              <li key={v.id}>
                <button type="button" id={`version-${v.id}`} className={`version-pill ${v.id === effectiveVersion && !asOf ? 'active' : ''}`} onClick={() => { setVersionId(v.id); setAsOf(''); }}>
                  <strong>v{v.versionLabel}</strong>
                  <Chip>{v.status}</Chip>
                  <span className="small muted">{fmtDate(v.effectiveFrom)} → {v.effectiveTo ? fmtDate(v.effectiveTo) : v.status === 'published' ? 'present' : '—'}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="toolbar">
        {!simple && <div className="segmented" role="tablist">
          <button type="button" role="tab" id="doc-tab-tree" aria-selected={mode === 'tree'} className={mode === 'tree' ? 'active' : ''} onClick={() => setMode('tree')}>Clause tree</button>
          <button type="button" role="tab" id="doc-tab-impact" aria-selected={mode === 'impact'} className={mode === 'impact' ? 'active' : ''} onClick={() => setMode('impact')}>Impact</button>
        </div>}
        {mode === 'tree' && (
          <label className="field inline" htmlFor="doc-asof">
            <span>View as of</span>
            <input id="doc-asof" type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value)} />
            {asOf && <button type="button" id="doc-asof-clear" className="btn btn-ghost btn-sm" onClick={() => setAsOf('')}>Clear</button>}
          </label>
        )}
      </div>

      {mode === 'tree' ? (
        <div className="panel glass">
          <AsyncView state={clausesState} emptyTitle="No clauses" emptyIcon="§">
            {(clauses) => <ClauseTree clauses={clauses} onSelect={(c) => { setSelected(c); setImpactClause(c); }} />}
          </AsyncView>
        </div>
      ) : (
        <ImpactPanel versionId={effectiveVersion} clauseId={impactClause?.clauseId} clauseLabel={impactClause?.num || impactClause?.eid} onClearClause={() => setImpactClause(null)} />
      )}
      </>}
      <ClauseDrawer clause={selected} onClose={() => setSelected(null)} onJump={(id) => setSelected(allClauses.find((c) => c.clauseId === id) || null)} />
    </section>
  );
}

export function LibraryView() {
  const { isAdmin } = useAuth();
  const [tab, setTab] = useState('docs');
  const [doc, setDoc] = useState(null);
  const [q, setQ] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const docs = useApi('library.listDocuments', {});

  if (doc) return <DocumentView doc={doc} onBack={() => setDoc(null)} />;

  return (
    <section className="fade-in">
      <PageHeader title="Policy Library" subtitle="Versioned, clause-level policy corpus">
        {isAdmin && <button type="button" id="library-import-md" className="btn btn-secondary" onClick={() => setImportOpen(true)}>＋ Import Markdown</button>}
      </PageHeader>
      <div className="toolbar">
        <div className="segmented" role="tablist">
          <button type="button" role="tab" id="library-tab-docs" aria-selected={tab === 'docs'} className={tab === 'docs' ? 'active' : ''} onClick={() => setTab('docs')}>Documents</button>
          {isAdmin && <button type="button" role="tab" id="library-tab-ingest" aria-selected={tab === 'ingest'} className={tab === 'ingest' ? 'active' : ''} onClick={() => setTab('ingest')}>Ingest PDFs</button>}
        </div>
        {tab === 'docs' && <input id="library-search" className="search" type="search" placeholder="Search documents…" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>

      {tab === 'docs' && (
        <AsyncView state={docs} emptyTitle="No documents yet" emptyIcon="📚" empty={isAdmin ? 'Import Markdown or ingest PDFs to get started.' : 'Policies will appear here once published.'}>
          {(list) => (
            <div className="card-grid">
              {list.filter((d) => !q || `${d.title} ${d.department}`.toLowerCase().includes(q.toLowerCase())).map((d) => (
                <button type="button" key={d.id} id={`doc-${d.id}`} className="doc-card glass" onClick={() => setDoc(d)}>
                  <div className="doc-card-top">
                    <span className="doc-icon" aria-hidden="true">📄</span>
                    {d.currentVersion?.status && <Chip>{d.currentVersion.status}</Chip>}
                  </div>
                  <h2 className="doc-title">{d.title}</h2>
                  <p className="muted small">{d.department || 'General'}{d.jurisdictions?.length ? ` · ${d.jurisdictions.join(', ')}` : ''}</p>
                  <div className="doc-stats">
                    <span><strong>{d.currentVersion?.versionLabel ? `v${d.currentVersion.versionLabel}` : '—'}</strong> current</span>
                    <span><strong>{d.versionCount ?? 0}</strong> versions</span>
                    <span><strong>{d.clauseCount ?? 0}</strong> clauses</span>
                  </div>
                  {d.currentVersion?.effectiveFrom && <p className="small muted">Effective {fmtDate(d.currentVersion.effectiveFrom)}</p>}
                </button>
              ))}
            </div>
          )}
        </AsyncView>
      )}
      {tab === 'ingest' && isAdmin && (
        <Suspense fallback={<Loading />}><div className="panel glass legacy"><UploadInterface /></div></Suspense>
      )}
      <ImportMarkdownModal open={importOpen} onClose={() => setImportOpen(false)} onImported={() => docs.reload()} />
    </section>
  );
}

export default LibraryView;

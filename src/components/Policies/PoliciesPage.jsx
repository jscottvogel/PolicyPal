import { lazy, Suspense, useMemo, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useApi, PageHeader, AsyncView, Chip, Modal, Loading, ErrorBox, fmtDate, today } from '../ui';
import { DocumentView } from '../Library/LibraryView';
import { VersionEditor } from '../Editor/EditorView';
import { ChainProgress, TierChip, TIER_TONE } from '../Reviews/ReviewParts';
import { ChainEditor } from '../Settings/ChainEditor';
import TonePanel, { ToneScore } from '../Authoring/TonePanel';
import { OverrideRequestBox } from '../Overrides/OverridePanel';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useI18n } from '../../i18n';

const AiDraftModal = lazy(() => import('../Authoring/AiDraftModal'));
const TemplateGallery = lazy(() => import('../Templates/TemplateGallery'));

const ConflictsView = lazy(() => import('../Conflicts/ConflictsView'));
const LibraryView = lazy(() => import('../Library/LibraryView'));
const UploadInterface = lazy(() => import('../Upload/UploadInterface').then((m) => ({ default: m.UploadInterface })));

const TIERS = ['low', 'standard', 'high', 'critical'];

/* ---------------------------------- Reader (employee / reviewer) ---------------------------------- */

/** Approved translation of a published version, always labelled as non-authoritative with a way back to English. */
function TranslatedPolicy({ doc, lang, onBack, onOriginal }) {
  const { t } = useI18n();
  const s = useApi('translations.forVersion', { versionId: doc.currentVersion.id, lang });
  return (
    <section className="fade-in">
      <PageHeader title={doc.title} subtitle={`v${doc.currentVersion.versionLabel}`}>
        <button type="button" id="reader-back" className="btn btn-ghost" onClick={onBack}>{t('policies.back')}</button>
        <button type="button" id="reader-original" className="btn btn-secondary" onClick={onOriginal}>{t('translation.showOriginal')}</button>
      </PageHeader>
      <div className="banner banner-amber" role="note" data-testid="translation-notice">{t('translation.banner')}</div>
      <AsyncView state={s} emptyTitle={t('translation.none')}>
        {(tr) => <article className="glass panel markdown" lang={tr.lang}><ReactMarkdown remarkPlugins={[remarkGfm]}>{tr.markdown}</ReactMarkdown></article>}
      </AsyncView>
    </section>
  );
}

function PolicyReader() {
  const { t, lang } = useI18n();
  const docs = useApi('library.listDocuments', {});
  const avail = useApi('translations.available', { lang }, { skip: lang === 'en' });
  const [q, setQ] = useState('');
  const [doc, setDoc] = useState(null);
  const [translated, setTranslated] = useState(false);
  const has = (d) => lang !== 'en' && (avail.data || []).includes(d.currentVersion?.id);
  if (doc && translated && has(doc)) return <TranslatedPolicy doc={doc} lang={lang} onBack={() => setDoc(null)} onOriginal={() => setTranslated(false)} />;
  if (doc) return (
    <>
      {has(doc) && (
        <div className="row-end"><button type="button" id="reader-translated" className="btn btn-secondary btn-sm" onClick={() => setTranslated(true)}>{t('translation.showTranslation')}</button></div>
      )}
      <DocumentView doc={doc} simple backLabel={t('policies.back')} onBack={() => setDoc(null)} />
    </>
  );
  return (
    <section className="fade-in">
      <PageHeader title={t('policies.title')} subtitle={t('policies.subtitle')}>
        <input id="policies-search" className="search" type="search" placeholder={t('policies.search')} aria-label={t('policies.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </PageHeader>
      <AsyncView state={docs} emptyIcon="📚" emptyTitle={t('policies.empty')}>
        {(list) => {
          const shown = list.filter((d) => d.currentVersion?.status === 'published')
            .filter((d) => !q || `${d.title} ${d.department ?? ''}`.toLowerCase().includes(q.toLowerCase()));
          return shown.length ? (
            <div className="card-grid">
              {shown.map((d) => (
                <button type="button" key={d.id} id={`policy-${d.id}`} className="doc-card glass" onClick={() => { setDoc(d); setTranslated(has(d)); }}>
                  <div className="doc-card-top"><span className="doc-icon" aria-hidden="true">📄</span><Chip tone="green">v{d.currentVersion.versionLabel}</Chip>{has(d) && <Chip tone="indigo">{t('translation.available')}</Chip>}</div>
                  <h2 className="doc-title">{d.title}</h2>
                  <p className="muted small">{d.department || t('policies.general')}{d.jurisdictions?.length ? ` · ${d.jurisdictions.join(', ')}` : ''}</p>
                  {d.currentVersion.effectiveFrom && <p className="small muted">{t('policies.effective', { date: fmtDate(d.currentVersion.effectiveFrom) })}</p>}
                </button>
              ))}
            </div>
          ) : <p className="muted">{t('policies.noMatch', { q })}</p>;
        }}
      </AsyncView>
    </section>
  );
}

/* ---------------------------------- Workspace (admin) ---------------------------------- */

function NewPolicyModal({ open, onClose, onCreated, onTemplates }) {
  const [mode, setMode] = useState('author');
  const [f, setF] = useState({ title: '', department: '', ownerId: '', markdown: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const onFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setF((x) => ({ ...x, markdown: text, title: x.title || file.name.replace(/\.(md|markdown|txt)$/i, '').replace(/[-_]+/g, ' ') }));
  };
  const create = async () => {
    setBusy(true); setErr('');
    try { const r = await mutate('reviews.newPolicy', f); onCreated(r); setF({ title: '', department: '', ownerId: '', markdown: '' }); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title="New policy" id="new-policy-modal">
      <div className="segmented" role="tablist">
        {[['author', '✎ Author'], ['upload', '⇪ Upload text / Markdown'], ['pdf', '📄 Ingest PDF'], ['template', '📋 From template']].map(([k, l]) => (
          <button key={k} type="button" role="tab" id={`newpol-${k}`} aria-selected={mode === k} className={mode === k ? 'active' : ''} onClick={() => (k === 'template' ? onTemplates() : setMode(k))}>{l}</button>
        ))}
      </div>
      {mode === 'pdf' ? (
        <Suspense fallback={<Loading />}><div className="legacy"><UploadInterface /></div></Suspense>
      ) : (
        <>
          {err && <div className="banner banner-red">{err}</div>}
          <p className="small muted">New policies start as a <strong>draft</strong>. Map controls, run pre-checks, then submit for review.</p>
          <div className="form-grid">
            <label className="field span-2"><span>Title</span><input id="newpol-title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
            <label className="field"><span>Department</span><input id="newpol-dept" value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })} /></label>
            <label className="field"><span>Owner (email or user id)</span><input id="newpol-owner" value={f.ownerId} onChange={(e) => setF({ ...f, ownerId: e.target.value })} /></label>
            {mode === 'upload' && <label className="field span-2"><span>File (.md, .txt)</span><input id="newpol-file" type="file" accept=".md,.markdown,.txt,text/plain,text/markdown" onChange={onFile} /></label>}
            <label className="field span-2"><span>Content (Markdown)</span><textarea id="newpol-md" className="mono" rows={10} value={f.markdown} onChange={(e) => setF({ ...f, markdown: e.target.value })} placeholder={'## Purpose\n\n…\n\n## Policy\n\nEmployees must …'} /></label>
          </div>
          <div className="row-end"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button type="button" id="newpol-create" className="btn btn-primary" disabled={busy || !f.title.trim()} onClick={create}>{busy ? 'Creating…' : 'Create draft'}</button></div>
        </>
      )}
    </Modal>
  );
}

/** Pre-review checks + submission with optional chain override. */
function SubmitModal({ open, version, onClose, onSubmitted }) {
  const pre = useApi('reviews.precheck', { versionId: version?.id }, { skip: !open || !version });
  const settings = useApi('settings.get', {}, { skip: !open });
  const [effectiveFrom, setEffectiveFrom] = useState(today());
  const [comment, setComment] = useState('');
  const [override, setOverride] = useState(false);
  const [stages, setStages] = useState([]);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [waive, setWaive] = useState(false);
  const [waiveReason, setWaiveReason] = useState('');
  const [toneBusy, setToneBusy] = useState(false);
  const p = pre.data;
  const template = p?.template || settings.data?.chains?.find((c) => c.tier === p?.tier)?.stages;
  const shownTemplate = template && waive ? template.filter((s) => !(s.kind === 'areas' && (s.areas || []).includes('tone')) && !(s.kind === 'roles' && (s.roles || []).includes('legal') && !(settings.data?.chains?.find((c) => c.tier === p?.tier)?.stages || []).some((x) => x.kind === 'roles' && (x.roles || []).includes('legal')))) : template;
  const runTone = async () => { setToneBusy(true); try { await mutate('authoring.toneCheck', { versionId: version.id, trigger: 'precheck' }); await pre.reload(); } catch (e) { setErr(e.message); } finally { setToneBusy(false); } };

  const [ovrIds, setOvrIds] = useState({});
  const setOvr = (k) => (id) => setOvrIds((m) => (m[k] === id ? m : { ...m, [k]: id }));
  const backdated = effectiveFrom < today();
  const target = version ? { versionId: version.id, documentId: version.documentId || undefined } : {};
  const needIds = [override && 'chain', waive && 'waive', backdated && 'backdate'].filter(Boolean);
  const missing = needIds.some((k) => !ovrIds[k]);

  const submit = async () => {
    setBusy(true); setErr('');
    try {
      const r = await mutate('lifecycle.submit', {
        versionId: version.id, comment: comment || undefined, effectiveFrom,
        ...(override ? { chainOverride: stages } : {}),
        ...(waive ? { waiveAiStages: true } : {}),
        overrideIds: needIds.map((k) => ovrIds[k]).filter(Boolean),
      });
      onSubmitted(r);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title="Submit for review" id="submit-modal">
      {pre.loading ? <Loading label="Running pre-review checks…" /> : pre.error ? <ErrorBox error={pre.error} onRetry={pre.reload} /> : p && (
        <>
          <ul className="check-list">
            <li className={p.conflicts.length ? 'warn' : 'ok'}><strong>Conflicts</strong> {p.conflicts.length ? `${p.conflicts.length} open conflict(s) involve this policy` : 'None open'}</li>
            <li className={p.rules.broken.length ? 'warn' : 'ok'}><strong>Decision rules</strong> {p.rules.linked} linked{p.rules.broken.length ? ` · ${p.rules.broken.length} point at clauses removed in this draft` : ''}</li>
            <li className={p.mapping.unmapped.length ? 'warn' : 'ok'}><strong>Control mapping</strong> {p.mapping.mapped}/{p.mapping.total} clauses mapped{p.mapping.unmapped.length ? ` · ${p.mapping.unmapped.length} obligation(s) unmapped` : ''}</li>
            <li className="ok"><strong>Areas</strong> {p.areas.length ? p.areas.map((a) => <Chip key={a} tone="violet">{a}</Chip>) : <span className="muted">none detected (from {p.mappedControls} mapped controls)</span>}</li>
            <li className="ok"><strong>Sensitivity</strong> <TierChip tier={p.tier} overridden={!!p.sensitivityOverride} /> {p.sensitivityOverride ? <span className="small muted">override of {p.derivedSensitivity}: {p.sensitivityReason}</span> : <span className="small muted">system-derived</span>}</li>
            <li className={!p.tone || p.tone.stale || p.tone.score < p.toneThreshold ? 'warn' : 'ok'}><strong>Tone &amp; style</strong>
              {p.tone ? <><ToneScore score={p.tone.score} threshold={p.toneThreshold} />{p.tone.stale && <Chip tone="amber">stale</Chip>}</> : <span className="small muted">not checked</span>}
              <button type="button" id="submit-tone-run" className="btn btn-ghost btn-sm" disabled={toneBusy} onClick={runTone}>{toneBusy ? 'Checking…' : p.tone ? 'Re-check' : 'Check now'}</button>
            </li>
            {p.origin === 'ai' && (
              <li className="warn"><strong>✨ AI draft</strong> <span className="small">{p.aiStagesRequired ? 'Tone & Style and Legal review stages are added to the chain.' : 'Extra AI-draft stages are disabled in Settings.'}</span></li>
            )}
          </ul>
          {p.mapping.unmapped.length > 0 && (
            <details className="small"><summary>Unmapped obligations</summary>
              <ul className="plain">{p.mapping.unmapped.map((c) => <li key={c.clauseId}><span className="mono">{c.eid}</span> {c.heading || c.text}</li>)}</ul>
              <p className="muted">Map them from Compliance → Controls (use “Suggest mappings”) to route to the right reviewers.</p>
            </details>
          )}
          {shownTemplate && !override && (
            <div className="panel inset"><h3 className="small muted">Approval chain ({p.tier})</h3>
              <ChainProgress chain={shownTemplate.map((s) => ({ ...s, slots: s.kind === 'areas' ? (s.areas || p.areas).map((a) => ({ slot: `area:${a}`, label: a === 'tone' ? 'Tone & Style' : a })) : s.kind === 'roles' ? (s.roles || []).map((r) => ({ slot: `role:${r}`, label: r })) : [{ slot: 'owner', label: 'Owner' }] })).filter((s) => s.slots.length)} currentStage={-1} />
            </div>
          )}
          {p.aiStagesRequired && (
            <>
              <label className="check"><input type="checkbox" id="submit-waive-ai" checked={waive} onChange={(e) => setWaive(e.target.checked)} /> Waive the AI-draft Tone &amp; Style / Legal stages (needs a second admin)</label>
              {waive && <OverrideRequestBox kind="waive_ai_stages" target={target} idPrefix="submit-waive" onApproved={setOvr('waive')} />}
            </>
          )}
          <label className="check"><input type="checkbox" id="submit-override" checked={override} onChange={(e) => { setOverride(e.target.checked); if (e.target.checked && template) setStages(template); }} /> Override approval chain for this submission (needs a second admin)</label>
          {override && (
            <div className="panel inset">
              <ChainEditor value={stages} onChange={setStages} idPrefix="sub" />
              <OverrideRequestBox kind="chain_override" target={target} params={{ stages }} idPrefix="submit-chain" onApproved={setOvr('chain')} />
            </div>
          )}
          <div className="form-grid">
            <label className="field"><span>Requested effective date</span><input id="submit-effective" type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} /></label>
            <label className="field"><span>Note to reviewers</span><input id="submit-comment" value={comment} onChange={(e) => setComment(e.target.value)} /></label>
          </div>
          {backdated && <OverrideRequestBox kind="backdate" target={target} params={{ effectiveFrom }} idPrefix="submit-backdate" onApproved={setOvr('backdate')} />}
          {err && <div className="banner banner-red">{err}</div>}
          <div className="row-end">
            <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
            <button type="button" id="submit-confirm" className="btn btn-primary" disabled={busy || (override && !stages.length) || missing} onClick={submit}>{busy ? 'Submitting…' : missing ? 'Awaiting override approval' : p.ok ? '🚀 Submit for review' : 'Submit anyway'}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

function RoutingPanel({ doc, version, onChanged }) {
  const r = useApi('settings.getPolicyRouting', { documentId: doc.id });
  const req = useApi('reviews.getRequest', { versionId: version.id }, { skip: version.status !== 'review' });
  const [tier, setTier] = useState('');
  const [reason, setReason] = useState('');
  const [owner, setOwner] = useState(null);
  const [msg, setMsg] = useState(null);
  const [downId, setDownId] = useState(null);
  const d = r.data;
  const current = d ? (d.sensitivityOverride || d.sensitivity || 'standard') : 'standard';
  const isDown = (t) => d && TIERS.indexOf(t ?? (d.sensitivity || 'standard')) < TIERS.indexOf(current);
  const act = async (fn, ok) => { setMsg(null); try { await fn(); setMsg({ tone: 'green', text: ok }); r.reload(); onChanged?.(); } catch (e) { setMsg({ tone: 'red', text: e.message }); } };
  return (
    <div className="panel glass">
      <h2 className="panel-title">Routing</h2>
      {msg && <div className={`banner banner-${msg.tone}`}>{msg.text}</div>}
      {r.loading ? <Loading /> : d && (
        <>
          <div className="tag-row"><span className="small muted">Sensitivity</span><TierChip tier={d.sensitivityOverride || d.sensitivity || 'standard'} overridden={!!d.sensitivityOverride} />
            {d.sensitivityOverride && <span className="small muted">system: {d.sensitivity || '—'}</span>}</div>
          {d.sensitivityReason && <p className="small muted">Override reason: {d.sensitivityReason}</p>}
          <div className="tag-row"><span className="small muted">Areas</span>{d.areas?.length ? d.areas.map((a) => <Chip key={a} tone="violet">{a}</Chip>) : <span className="small muted">— (computed at pre-check)</span>}</div>
          <details className="small"><summary>Override sensitivity</summary>
            <div className="tag-row">{TIERS.map((t) => <button key={t} type="button" id={`tier-${t}`} className={`btn btn-sm ${tier === t ? 'btn-primary' : 'btn-ghost'}`} style={tier === t ? undefined : { color: `var(--${TIER_TONE[t] === 'teal' ? 'teal' : TIER_TONE[t]})` }} onClick={() => setTier(t)}>{t}</button>)}</div>
            <input id="tier-reason" placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: '100%' }} />
            {tier && isDown(tier) && <OverrideRequestBox kind="sensitivity_downgrade" target={{ documentId: doc.id }} params={{ tier }} idPrefix="tier-down" onApproved={setDownId} />}
            <div className="row-end" style={{ marginTop: 8 }}>
              {d.sensitivityOverride && <button type="button" id="tier-clear" className="btn btn-ghost btn-sm" disabled={isDown(null)} title={isDown(null) ? 'Clearing lowers sensitivity: request a downgrade to the system tier instead' : undefined} onClick={() => act(() => mutate('settings.setSensitivity', { documentId: doc.id, tier: null }), 'Override cleared.')}>Clear override</button>}
              <button type="button" id="tier-save" className="btn btn-secondary btn-sm" disabled={!tier || !reason.trim() || (isDown(tier) && !downId)} onClick={() => act(() => mutate('settings.setSensitivity', { documentId: doc.id, tier, reason, overrideId: isDown(tier) ? downId : undefined }), 'Sensitivity overridden.')}>Apply</button>
            </div>
          </details>
          <label className="field" style={{ marginTop: 10 }}><span>Owner (signs off)</span>
            <div className="tag-row" style={{ margin: 0 }}>
              <input id="owner-id" value={owner ?? d.ownerId ?? ''} onChange={(e) => setOwner(e.target.value)} placeholder="email or user id" style={{ flex: 1 }} />
              <button type="button" id="owner-save" className="btn btn-ghost btn-sm" disabled={owner == null} onClick={() => act(() => mutate('settings.setOwner', { documentId: doc.id, ownerId: owner }), 'Owner saved.')}>Save</button>
            </div>
          </label>
        </>
      )}
      {req.data && (
        <>
          <h3 className="small muted">Review progress</h3>
          <ChainProgress chain={req.data.chain} currentStage={req.data.currentStage} status={req.data.status} tasks={req.data.tasks} />
          {req.data.comments?.length > 0 && <p className="small"><Chip tone="amber">💬 {req.data.comments.length}</Chip> reviewer comment(s) — see Reviews</p>}
        </>
      )}
    </div>
  );
}

function VersionWorkspace({ row, onBack }) {
  const detail = useApi('library.getDocument', { documentId: row.documentId });
  const [versionId, setVersionId] = useState(row.versionId);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [nonce, setNonce] = useState(0);
  const versions = detail.data?.versions || [];
  const version = versions.find((v) => v.id === versionId);
  const doc = detail.data ? { id: row.documentId, title: row.title, ...(detail.data.document || {}) } : null;

  const newDraft = async () => {
    const from = version || versions.find((v) => v.status === 'published');
    const { versionId: vid } = await mutate('lifecycle.createDraft', { documentId: row.documentId, fromVersionId: from?.id, versionLabel: `${from?.versionLabel || '1.0'}-draft` });
    await detail.reload(); setVersionId(vid);
  };

  return (
    <section className="fade-in">
      <PageHeader title={row.title} subtitle={row.department || 'Policy'}>
        <button type="button" id="ws-back" className="btn btn-ghost" onClick={onBack}>← Workspace</button>
        <select id="ws-version" value={versionId} onChange={(e) => setVersionId(e.target.value)}>
          {versions.map((v) => <option key={v.id} value={v.id}>v{v.versionLabel} — {v.status}</option>)}
        </select>
        <button type="button" id="ws-new-draft" className="btn btn-secondary" onClick={() => newDraft().catch((e) => alert(e.message))}>＋ New draft</button>
      </PageHeader>
      {detail.loading ? <Loading /> : detail.error ? <ErrorBox error={detail.error} onRetry={detail.reload} /> : version && doc && (
        <VersionEditor key={version.id + nonce} doc={doc} version={version} versions={versions}
          onChanged={detail.reload}
          onRequestSubmit={() => setSubmitOpen(true)}
          extraSide={<><RoutingPanel key={version.id + nonce} doc={doc} version={version} onChanged={detail.reload} /><TonePanel key={`tone-${version.id}-${nonce}`} version={version} /></>} />
      )}
      {version && <SubmitModal open={submitOpen} version={version} onClose={() => setSubmitOpen(false)} onSubmitted={async () => { setSubmitOpen(false); await detail.reload(); setNonce((n) => n + 1); }} />}
    </section>
  );
}

const WS_TABS = [['draft', 'Drafts'], ['review', 'In review'], ['approved', 'Approved'], ['published', 'Published'], ['retired', 'Retired'], ['conflicts', 'Conflicts'], ['library', 'Library']];

function PolicyWorkspace() {
  const ws = useApi('reviews.workspace', {});
  const [tab, setTab] = useState('draft');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);
  const [newOpen, setNewOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [gallery, setGallery] = useState(() => { const id = sessionStorage.getItem('pp.openTemplate'); sessionStorage.removeItem('pp.openTemplate'); return id ? { id: id === 'all' ? undefined : id } : null; });
  const counts = useMemo(() => (ws.data || []).reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}), [ws.data]);
  const openCreated = async (r) => {
    const rows = await callApi('reviews.workspace');
    ws.reload();
    const row = (rows || []).find((x) => x.versionId === r.versionId);
    if (row) setOpen(row);
  };

  if (open) return <VersionWorkspace row={open} onBack={() => { setOpen(null); ws.reload(); }} />;

  if (gallery) return (
    <section className="fade-in">
      <PageHeader title="Policy templates" subtitle="Open-source policies mapped to your frameworks — start a draft in seconds">
        <button type="button" id="tpl-back" className="btn btn-ghost" onClick={() => setGallery(null)}>← Back to policies</button>
      </PageHeader>
      <Suspense fallback={<Loading />}><TemplateGallery initialTemplateId={gallery.id} onCreated={(r) => { setGallery(null); openCreated(r); }} /></Suspense>
    </section>
  );

  return (
    <section className="fade-in">
      <PageHeader title="Policies" subtitle="Author, check, route for review and publish">
        <button type="button" id="ws-ai-draft" className="btn btn-secondary" onClick={() => setAiOpen(true)}>✨ Draft from controls</button>
        <button type="button" id="ws-templates" className="btn btn-secondary" onClick={() => setGallery({})}>📋 From template</button>
        <button type="button" id="ws-new-policy" className="btn btn-primary" onClick={() => setNewOpen(true)}>＋ New policy</button>
      </PageHeader>
      <div className="toolbar wrap">
        <div className="segmented" role="tablist">
          {WS_TABS.map(([k, l]) => (
            <button key={k} type="button" role="tab" id={`ws-tab-${k}`} aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
              {l}{counts[k] ? <span className="tab-count">{counts[k]}</span> : null}
            </button>
          ))}
        </div>
        {!['conflicts', 'library'].includes(tab) && <input id="ws-search" className="search" type="search" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>
      {tab === 'conflicts' ? <Suspense fallback={<Loading />}><ConflictsView /></Suspense>
        : tab === 'library' ? <Suspense fallback={<Loading />}><LibraryView /></Suspense>
          : (
            <AsyncView state={ws} emptyIcon="✎" emptyTitle="No policies yet" empty="Create a new policy to get started.">
              {(rows) => {
                const list = rows.filter((r) => r.status === tab && (!q || `${r.title} ${r.department ?? ''}`.toLowerCase().includes(q.toLowerCase())));
                if (!list.length) return <p className="muted">Nothing in {WS_TABS.find((t) => t[0] === tab)[1].toLowerCase()}.</p>;
                return (
                  <div className="panel glass table-scroll tall">
                    <table className="table hover">
                      <thead><tr><th>Policy</th><th>Version</th><th>Sensitivity</th><th>Areas</th>{tab === 'review' && <th>Stage</th>}<th>Updated</th></tr></thead>
                      <tbody>
                        {list.map((r) => (
                          <tr key={r.versionId} id={`ws-row-${r.versionId}`} tabIndex={0} onClick={() => setOpen(r)} onKeyDown={(e) => e.key === 'Enter' && setOpen(r)}>
                            <td><strong>{r.title}</strong>{r.origin === 'ai' && <> <Chip tone="violet" title="AI-drafted">✨ AI</Chip></>}{r.origin === 'template' && <> <Chip tone="teal" title="Created from an open-source template">📋 Template</Chip></>}{r.requestKind === 'refresh' && <> <Chip tone="amber" title="Tone refresh review open">↻ refresh</Chip></>}<div className="small muted">{r.department || 'General'}</div></td>
                            <td className="mono">v{r.versionLabel}</td>
                            <td><TierChip tier={r.tier} overridden={r.tierOverridden} /></td>
                            <td><div className="tag-row" style={{ margin: 0 }}>{(r.areas || []).slice(0, 4).map((a) => <Chip key={a} tone="violet">{a}</Chip>)}</div></td>
                            {tab === 'review' && <td>{r.requestId ? <Chip tone="indigo">{(r.currentStage ?? 0) + 1}/{r.stageCount} · {r.stageName}</Chip> : <span className="muted small">legacy</span>}</td>}
                            <td className="small muted nowrap">{fmtDate(r.effectiveFrom || r.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              }}
            </AsyncView>
          )}
      <NewPolicyModal open={newOpen} onClose={() => setNewOpen(false)} onTemplates={() => { setNewOpen(false); setGallery({}); }} onCreated={async (r) => {
        setNewOpen(false);
        const rows = await callApi('reviews.workspace');
        ws.reload();
        const row = (rows || []).find((x) => x.versionId === r.versionId);
        if (row) setOpen(row);
      }} />
      {aiOpen && (
        <Suspense fallback={null}>
          <AiDraftModal open={aiOpen} onClose={() => setAiOpen(false)} onCreated={async (r) => {
            setAiOpen(false);
            const rows = await callApi('reviews.workspace');
            ws.reload();
            const row = (rows || []).find((x) => x.versionId === r.versionId);
            if (row) setOpen(row);
          }} />
        </Suspense>
      )}
    </section>
  );
}

export default function PoliciesPage() {
  const { isAdmin } = useAuth();
  return isAdmin ? <PolicyWorkspace /> : <PolicyReader />;
}

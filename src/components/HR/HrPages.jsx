import { useEffect, useRef, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, Modal, fmtDate, Loading, ErrorBox } from '../ui';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useI18n } from '../../i18n';

const STATUS_TONE = { acknowledged: 'green', opened: 'indigo', pending: 'slate', overdue: 'red' };
const TICKET_TONE = { open: 'amber', in_progress: 'indigo', resolved: 'green', dismissed: 'slate' };
const PRIORITY_TONE = { urgent: 'red', high: 'amber', normal: 'slate', low: 'slate' };
const campaignFromHash = () => new URLSearchParams(location.hash.split('?')[1] || '').get('campaign');

/** Full-text reader: the Acknowledge button unlocks only after scrolling to the end. */
function AckReader({ campaignId, onClose, onDone }) {
  const { t, lang } = useI18n();
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState(null);
  const [atEnd, setAtEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  // Approved translation (never drafts). English stays the authoritative text that is acknowledged.
  const [tr, setTr] = useState(null);
  const [showTr, setShowTr] = useState(false);
  const bodyRef = useRef(null);
  const sentEnd = useRef(false);

  useEffect(() => {
    mutate('acks.open', { campaignId }).then((d) => { setDoc(d); if (d?.ack?.read_to_end_at) { setAtEnd(true); sentEnd.current = true; } }).catch((e) => setError(e.message));
  }, [campaignId]);
  useEffect(() => {
    if (lang === 'en' || !doc?.versionId) { setTr(null); setShowTr(false); return; }
    callApi('translations.forVersion', { versionId: doc.versionId, lang })
      .then((r) => { setTr(r || null); setShowTr(!!r); })
      .catch(() => setTr(null));
  }, [doc?.versionId, lang]);

  const onScroll = () => {
    const el = bodyRef.current;
    if (!el || sentEnd.current) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) {
      sentEnd.current = true;
      mutate('acks.readToEnd', { campaignId }).then(() => setAtEnd(true)).catch((e) => { sentEnd.current = false; setError(e.message); });
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run once after content renders (short policies fit without scrolling)
  useEffect(() => { if (doc) setTimeout(onScroll, 50); }, [doc]);

  const ack = async () => {
    setBusy(true);
    try { await mutate('acks.acknowledge', { campaignId }); onDone?.(); onClose(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  return (
    <Modal open title={doc ? `${doc.title} · v${doc.versionLabel}` : t('acks.loadingPolicy')} onClose={onClose} id="ack-reader">
      {error && <ErrorBox error={error} />}
      {!doc && !error && <Loading />}
      {doc && (
        <div className="ack-reader">
          {doc.changeSummary && <div className="banner banner-indigo" role="note"><strong>{t('acks.whatChanged')}</strong> {doc.changeSummary}</div>}
          {tr && (
            <div className="translation-bar">
              {showTr && <div className="banner banner-amber" role="note" data-testid="translation-notice">{t('translation.banner')}</div>}
              <button type="button" id="ack-toggle-translation" className="btn btn-ghost btn-sm" onClick={() => setShowTr((x) => !x)}>
                {showTr ? t('translation.showOriginal') : t('translation.showTranslation')}
              </button>
            </div>
          )}
          <div className="ack-body" ref={bodyRef} onScroll={onScroll} tabIndex={0} aria-label={t('acks.fullText')} lang={showTr && tr ? tr.lang : 'en'}>
            {showTr && tr ? (
              <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{tr.markdown}</ReactMarkdown></div>
            ) : doc.clauses.map((c) => (
              <div key={c.clauseId} className={`ack-clause depth-${Math.min(c.depth || 0, 3)}`}>
                {(c.num || c.heading) && <h4>{[c.num, c.heading].filter(Boolean).join(' ')}</h4>}
                {c.text && <p>{c.text}</p>}
              </div>
            ))}
            <div className="ack-end muted small">{t('acks.end')}</div>
          </div>
          <div className="modal-actions">
            <span className="muted small">{atEnd ? t('acks.reachedEnd') : t('acks.scrollToEnd')}</span>
            <button type="button" id="ack-confirm" className="btn btn-primary" disabled={!atEnd || busy || !!doc.ack?.acknowledged_at} onClick={ack}>
              {doc.ack?.acknowledged_at ? t('acks.acknowledged') : busy ? t('common.saving') : t('acks.confirm')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function MyAcknowledgements() {
  const { t } = useI18n();
  const s = useApi('acks.mine');
  const [openId, setOpenId] = useState(campaignFromHash());
  useEffect(() => {
    const h = () => { const c = campaignFromHash(); if (c) setOpenId(c); };
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);
  const pending = (s.data || []).filter((a) => !a.acknowledged_at).length;
  return (
    <div className="page">
      <PageHeader title={t('acks.title')} subtitle={pending ? t('acks.awaiting', { n: pending }) : t('acks.upToDate')} />
      <AsyncView state={s} emptyTitle={t('acks.empty')} emptyIcon="✅">
        {(rows) => (
          <div className="card-grid">
            {rows.map((a) => {
              const overdue = !a.acknowledged_at && a.due_date && a.due_date < new Date().toISOString().slice(0, 10);
              return (
                <article key={a.id} className={`ack-card glass ${a.acknowledged_at ? 'done' : ''}`}>
                  <div className="ack-card-top">
                    <h3>{a.doc_title} <span className="muted">v{a.version_label}</span></h3>
                    {a.acknowledged_at ? <Chip tone="green">{t('acks.acknowledged')}</Chip> : overdue ? <Chip tone="red">{t('acks.overdue')}</Chip> : <Chip tone="amber">{t('acks.pending')}</Chip>}
                  </div>
                  {a.change_summary && <p className="ack-summary">{a.change_summary}</p>}
                  <div className="ack-card-meta muted small">
                    {a.due_date && <span>{t('common.due', { date: a.due_date })}</span>}
                    {a.acknowledged_at && <span>{t('acks.acknowledgedOn', { date: fmtDate(a.acknowledged_at) })}</span>}
                  </div>
                  <button type="button" id={`ack-open-${a.id}`} className={`btn ${a.acknowledged_at ? 'btn-ghost' : 'btn-primary'} btn-sm`} onClick={() => setOpenId(a.id)}>
                    {a.acknowledged_at ? t('acks.readAgain') : t('acks.readAndAck')}
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </AsyncView>
      {openId && <AckReader campaignId={openId} onClose={() => { setOpenId(null); history.replaceState(null, '', '#acknowledgements'); }} onDone={s.reload} />}
    </div>
  );
}

export function MyTickets() {
  const { t: tt } = useI18n();
  const s = useApi('escalations.mine');
  return (
    <div className="page">
      <PageHeader title={tt('tickets.title')} subtitle={tt('tickets.subtitle')} />
      <AsyncView state={s} emptyTitle={tt('tickets.empty')} emptyIcon="🎫">
        {(rows) => (
          <div className="table-wrap glass">
            <table className="table">
              <thead><tr><th>{tt('tickets.ticket')}</th><th>{tt('tickets.topic')}</th><th>{tt('tickets.status')}</th><th>{tt('tickets.expected')}</th><th>{tt('tickets.opened')}</th></tr></thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id} id={`ticket-${t.id}`}>
                    <td><span className="mono">{t.id.slice(0, 8)}</span><div className="muted small ticket-q">{t.question}</div></td>
                    <td>{t.category ? <Chip tone={PRIORITY_TONE[t.priority] || 'slate'}>{t.category.replace(/_/g, ' ')}</Chip> : <span className="muted">{String(t.reason).replace(/_/g, ' ')}</span>}</td>
                    <td><Chip tone={TICKET_TONE[t.status]}>{tt(`tickets.statuses.${t.status}`)}</Chip>{t.resolution && <div className="muted small">{t.resolution}</div>}</td>
                    <td>{t.status === 'resolved' || t.status === 'dismissed' ? fmtDate(t.resolved_at) : t.sla_due_at ? tt('tickets.by', { date: String(t.sla_due_at).slice(0, 16).replace('T', ' ') }) : '—'}</td>
                    <td>{fmtDate(t.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AsyncView>
    </div>
  );
}

const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function NewCampaign({ onCreated }) {
  const docs = useApi('library.listDocuments');
  const [f, setF] = useState({ documentId: '', versionId: '', title: '', departments: '', jurisdictions: '', roles: '', dueDate: '' });
  const [versions, setVersions] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => {
    if (!f.documentId) { setVersions([]); return; }
    callApi('library.getDocument', { documentId: f.documentId }).then((d) => {
      const pub = (d?.versions || []).filter((v) => v.status === 'published');
      setVersions(pub);
      setF((x) => ({ ...x, versionId: pub[0]?.id || '' }));
    }).catch((e) => setErr(e.message));
  }, [f.documentId]);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await mutate('acks.createCampaign', { versionId: f.versionId, title: f.title, dueDate: f.dueDate || null,
        audience: { departments: splitList(f.departments), jurisdictions: splitList(f.jurisdictions), roles: splitList(f.roles) } });
      setF({ documentId: '', versionId: '', title: '', departments: '', jurisdictions: '', roles: '', dueDate: '' });
      onCreated();
    } catch (e2) { setErr(e2.message); } finally { setBusy(false); }
  };
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <form className="glass panel campaign-form" onSubmit={submit}>
      <h3>New acknowledgement campaign</h3>
      {err && <ErrorBox error={err} />}
      <div className="form-grid">
        <label className="field" htmlFor="camp-doc"><span>Policy</span>
          <select id="camp-doc" value={f.documentId} onChange={set('documentId')} required>
            <option value="">Select a policy…</option>
            {(docs.data || []).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </label>
        <label className="field" htmlFor="camp-version"><span>Published version</span>
          <select id="camp-version" value={f.versionId} onChange={set('versionId')} required disabled={!versions.length}>
            {versions.map((v) => <option key={v.id} value={v.id}>v{v.versionLabel || v.version_label}</option>)}
          </select>
        </label>
        <label className="field" htmlFor="camp-title"><span>Title (optional)</span><input id="camp-title" value={f.title} onChange={set('title')} placeholder="e.g. 2026 Handbook acknowledgement" /></label>
        <label className="field" htmlFor="camp-due"><span>Due date</span><input id="camp-due" type="date" value={f.dueDate} onChange={set('dueDate')} /></label>
        <label className="field" htmlFor="camp-dept"><span>Departments (comma-separated, blank = all)</span><input id="camp-dept" value={f.departments} onChange={set('departments')} /></label>
        <label className="field" htmlFor="camp-jur"><span>Jurisdictions (e.g. US, US-CA)</span><input id="camp-jur" value={f.jurisdictions} onChange={set('jurisdictions')} /></label>
        <label className="field" htmlFor="camp-roles"><span>Roles</span><input id="camp-roles" value={f.roles} onChange={set('roles')} /></label>
      </div>
      <button type="submit" id="camp-create" className="btn btn-primary" disabled={busy || !f.versionId}>{busy ? 'Creating…' : 'Launch campaign'}</button>
    </form>
  );
}

function CampaignDetail({ id, onClose }) {
  const s = useApi('acks.campaignStatus', { id });
  const [filter, setFilter] = useState('all');
  const download = async () => {
    try {
      const { filename, csv } = await callApi('acks.exportCsv', { id });
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      Object.assign(document.createElement('a'), { href: url, download: filename }).click();
      URL.revokeObjectURL(url);
    } catch (e) { alert(e.message); }
  };
  return (
    <Modal open title={s.data?.campaign?.title || 'Campaign'} onClose={onClose} id="campaign-detail">
      <AsyncView state={s}>
        {(d) => (
          <div>
            <div className="completion">
              <div className="completion-ring" style={{ '--pct': d.completion }}><span>{d.completion}%</span></div>
              <div>
                <div><strong>{d.acknowledged}</strong> of <strong>{d.total}</strong> acknowledged</div>
                <div className="muted small">{d.campaign.due_date ? `Due ${d.campaign.due_date}` : 'No due date'} · {d.campaign.status}</div>
              </div>
              <button type="button" id="campaign-export" className="btn btn-ghost btn-sm" onClick={download}>⬇ Export CSV</button>
            </div>
            <div className="segmented">
              {['all', 'pending', 'opened', 'overdue', 'acknowledged'].map((k) => (
                <button key={k} type="button" id={`campaign-filter-${k}`} className={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>{k}</button>
              ))}
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Employee</th><th>Department</th><th>Jurisdiction</th><th>Status</th><th>Acknowledged</th></tr></thead>
                <tbody>
                  {d.rows.filter((r) => filter === 'all' || r.status === filter).map((r) => (
                    <tr key={r.user_id}><td>{r.email || <span className="mono">{r.user_id}</span>}</td><td>{r.department || '—'}</td><td>{r.jurisdiction || '—'}</td>
                      <td><Chip tone={STATUS_TONE[r.status]}>{r.status}</Chip></td><td>{fmtDate(r.acknowledged_at)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </AsyncView>
    </Modal>
  );
}

export function AcknowledgementsAdmin() {
  const s = useApi('acks.listCampaigns');
  const [detail, setDetail] = useState(null);
  const [showNew, setShowNew] = useState(false);
  const remind = async () => {
    try { const r = await mutate('acks.sendReminders', {}); alert(`Sent ${r.sent} reminder(s).`); } catch (e) { alert(e.message); }
  };
  const close = async (id) => {
    if (!confirm('Close this campaign? Employees will no longer be asked to acknowledge.')) return;
    try { await mutate('acks.closeCampaign', { id }); s.reload(); } catch (e) { alert(e.message); }
  };
  return (
    <div className="page">
      <PageHeader title="Acknowledgements" subtitle="Track who has read and acknowledged each policy version">
        <button type="button" id="acks-remind" className="btn btn-ghost" onClick={remind}>🔔 Send reminders</button>
        <button type="button" id="acks-new" className="btn btn-primary" onClick={() => setShowNew((x) => !x)}>{showNew ? 'Cancel' : '+ New campaign'}</button>
      </PageHeader>
      {showNew && <NewCampaign onCreated={() => { setShowNew(false); s.reload(); }} />}
      <AsyncView state={s} emptyTitle="No campaigns yet" emptyIcon="📋">
        {(rows) => (
          <div className="table-wrap glass">
            <table className="table">
              <thead><tr><th>Campaign</th><th>Version</th><th>Due</th><th>Acknowledged</th><th>Status</th><th /></tr></thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td><button type="button" id={`campaign-${c.id}`} className="link-btn" onClick={() => setDetail(c.id)}>{c.title}</button></td>
                    <td>v{c.version_label}</td><td>{c.due_date || '—'}</td><td>{c.acknowledged}</td>
                    <td><Chip tone={c.status === 'active' ? 'green' : 'slate'}>{c.status}</Chip></td>
                    <td>{c.status === 'active' && <button type="button" id={`campaign-close-${c.id}`} className="btn btn-ghost btn-sm" onClick={() => close(c.id)}>Close</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AsyncView>
      {detail && <CampaignDetail id={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

/** Settings → HR tab. */
export function HrSettingsTab() {
  const s = useApi('hr.getSettings');
  const [f, setF] = useState(null);
  const [msg, setMsg] = useState(null);
  const [loaded, setLoaded] = useState(null);
  if (s.data && s.data !== loaded) { setLoaded(s.data); setF({ ...s.data, hrExtraReviewRoles: (s.data.hrExtraReviewRoles || []).join(', ') }); }
  if (s.loading || !f) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const save = async (e) => {
    e.preventDefault(); setMsg(null);
    try {
      await mutate('hr.saveSettings', { hr_contact: f.hrContact, ethics_hotline: f.ethicsHotline, notice_period_days: Number(f.noticePeriodDays),
        ack_reminder_days: Number(f.ackReminderDays), hr_requires_legal: !!f.hrRequiresLegal, sensitive_llm_check: !!f.sensitiveLlmCheck,
        hr_extra_review_roles: splitList(f.hrExtraReviewRoles) });
      setMsg({ ok: true, text: 'HR settings saved.' }); s.reload();
    } catch (e2) { setMsg({ ok: false, text: e2.message }); }
  };
  return (
    <form className="glass panel hr-settings" onSubmit={save}>
      <h3>Employee contacts</h3>
      <p className="section-help">Shown in the chat privacy notice and in replies to sensitive questions.</p>
      <div className="form-grid">
        <label className="field" htmlFor="hr-contact"><span>HR contact</span><input id="hr-contact" value={f.hrContact} onChange={(e) => set('hrContact', e.target.value)} placeholder="hr@company.com · ext. 4100" /></label>
        <label className="field" htmlFor="hr-hotline"><span>Ethics hotline</span><input id="hr-hotline" value={f.ethicsHotline} onChange={(e) => set('ethicsHotline', e.target.value)} placeholder="1-800-… or https://…" /></label>
      </div>
      <h3>Policy changes</h3>
      <div className="form-grid">
        <label className="field" htmlFor="hr-notice"><span>Notice period (days before an update takes effect)</span><input id="hr-notice" type="number" min="0" max="365" value={f.noticePeriodDays} onChange={(e) => set('noticePeriodDays', e.target.value)} /></label>
        <label className="field" htmlFor="hr-remind"><span>Acknowledgement reminder interval (days)</span><input id="hr-remind" type="number" min="1" max="60" value={f.ackReminderDays} onChange={(e) => set('ackReminderDays', e.target.value)} /></label>
      </div>
      <h3>Routing</h3>
      <label className="check" htmlFor="hr-legal"><input id="hr-legal" type="checkbox" checked={!!f.hrRequiresLegal} onChange={(e) => set('hrRequiresLegal', e.target.checked)} /> HR policies at Standard tier and above require a Legal review stage</label>
      <label className="field" htmlFor="hr-extra"><span>Extra HR reviewer roles (e.g. payroll, labor_relations)</span><input id="hr-extra" value={f.hrExtraReviewRoles} onChange={(e) => set('hrExtraReviewRoles', e.target.value)} /></label>
      <label className="check" htmlFor="hr-llm"><input id="hr-llm" type="checkbox" checked={!!f.sensitiveLlmCheck} onChange={(e) => set('sensitiveLlmCheck', e.target.checked)} /> Use the AI classifier in addition to keywords to detect sensitive chat topics</label>
      <p className="muted small">Chat logs are kept for {f.qaRetentionDays} days (Q&A retention setting).</p>
      {msg && <div className={`banner ${msg.ok ? 'banner-green' : 'banner-red'}`}>{msg.text}</div>}
      <button type="submit" id="hr-save" className="btn btn-primary">Save HR settings</button>
    </form>
  );
}

export default MyAcknowledgements;

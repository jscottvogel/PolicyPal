import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useApi, PageHeader, AsyncView, Chip, Modal, Loading, ErrorBox, fmtDate, today } from '../ui';
import { ClauseTree } from '../Library/LibraryView';
import { DiffView } from '../Editor/EditorView';

const RISK_TONE = { low: 'green', medium: 'amber', high: 'red', critical: 'red' };
const EX_TONE = { requested: 'amber', approved: 'green', rejected: 'red', cancelled: 'slate', revoked: 'red', expired: 'slate' };
const REVIEW_TONE = { ok: 'green', due_soon: 'amber', overdue: 'red' };
const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function useAct(onDone) {
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ tone: 'green', text: ok }); await onDone?.(); return true; } catch (e) { setMsg({ tone: 'red', text: e.message }); return false; } finally { setBusy(false); }
  };
  return { busy, act, banner: msg && <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div> };
}

/* ------------------------------- Exceptions ------------------------------- */

export function RequestExceptionModal({ open, doc, clauses = [], onClose }) {
  const blank = { clauseId: '', scope: 'individual', team: '', justification: '', compensatingControls: '', riskRating: 'medium', expiresAt: plusDays(90) };
  const [f, setF] = useState(blank);
  const { busy, act, banner } = useAct();
  const submit = async () => {
    const ok = await act(() => mutate('exceptions.request', { documentId: doc.id, ...f, clauseId: f.clauseId || undefined, team: f.scope === 'team' ? f.team || undefined : undefined }), 'Exception requested — approvers have been notified.');
    if (ok) setF(blank);
  };
  return (
    <Modal open={open} onClose={onClose} title={`Request exception — ${doc.title}`} id="exception-modal">
      {banner}
      <div className="form-grid">
        <label className="field span-2"><span>Clause (optional)</span>
          <select id="exc-clause" value={f.clauseId} onChange={(e) => setF({ ...f, clauseId: e.target.value })}>
            <option value="">Whole policy</option>
            {clauses.map((c) => <option key={c.clauseId} value={c.clauseId}>{c.num || c.eid} {c.heading || (c.text || '').slice(0, 60)}</option>)}
          </select></label>
        <label className="field"><span>Scope</span>
          <select id="exc-scope" value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })}><option value="individual">Just me</option><option value="team">My team</option></select></label>
        {f.scope === 'team' && <label className="field"><span>Team (defaults to your department)</span><input id="exc-team" value={f.team} onChange={(e) => setF({ ...f, team: e.target.value })} /></label>}
        <label className="field"><span>Risk rating</span>
          <select id="exc-risk" value={f.riskRating} onChange={(e) => setF({ ...f, riskRating: e.target.value })}>{['low', 'medium', 'high', 'critical'].map((r) => <option key={r}>{r}</option>)}</select></label>
        <label className="field"><span>Expires (max 365 days)</span><input id="exc-expires" type="date" min={plusDays(1)} max={plusDays(365)} value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} /></label>
        <label className="field span-2"><span>Justification</span><textarea id="exc-justification" rows={3} value={f.justification} onChange={(e) => setF({ ...f, justification: e.target.value })} /></label>
        <label className="field span-2"><span>Compensating controls</span><textarea id="exc-compensating" rows={2} value={f.compensatingControls} onChange={(e) => setF({ ...f, compensatingControls: e.target.value })} /></label>
      </div>
      <div className="row-end">
        <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
        <button type="button" id="exc-submit" className="btn btn-primary" disabled={busy || !f.justification.trim() || !f.expiresAt} onClick={submit}>{busy ? 'Submitting…' : 'Request exception'}</button>
      </div>
    </Modal>
  );
}

function ExceptionRow({ r, idPrefix, children }) {
  return (
    <li className="panel inset">
      <div className="tag-row" style={{ margin: 0 }}>
        <strong>{r.documentTitle}</strong>{r.clauseEid && <span className="mono small muted">{r.clauseEid}</span>}
        <Chip tone={EX_TONE[r.status]}>{r.status}</Chip><Chip tone={RISK_TONE[r.riskRating]}>{r.riskRating} risk</Chip>
        <Chip tone="slate">{r.scope === 'team' ? `team: ${r.team}` : 'individual'}</Chip>
      </div>
      <div className="small muted">By {r.requesterEmail || r.requesterId} · requested {fmtDate(r.createdAt)} · expires {fmtDate(r.expiresAt)}{r.requiredRoles?.length ? ` · needs: ${r.requiredRoles.join(', ')}` : ''}</div>
      <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{r.justification}</p>
      {r.compensatingControls && <p className="small muted">Compensating: {r.compensatingControls}</p>}
      {(r.approvals || []).length > 0 && <div className="small muted">{r.approvals.map((a, i) => <div key={i}>{a.role}: {a.decision} by {a.approverEmail || a.approverId}{a.comment ? ` — ${a.comment}` : ''}</div>)}</div>}
      {r.decisionNote && <div className="small muted">Note: {r.decisionNote}</div>}
      <div className="row-end" id={`${idPrefix}-${r.id}`}>{children}</div>
    </li>
  );
}

function revokeWith(act, id) {
  const reason = window.prompt('Reason for revoking this exception:');
  if (reason?.trim()) act(() => mutate('exceptions.revoke', { id, reason: reason.trim() }), 'Exception revoked.');
}

function MyExceptions() {
  const s = useApi('exceptions.mine', {});
  const { busy, act, banner } = useAct(s.reload);
  return (
    <>{banner}
      <AsyncView state={s} emptyIcon="🛂" emptyTitle="No exception requests" empty="Request one from a policy’s page.">
        {(rows) => <ul className="plain">{rows.map((r) => (
          <ExceptionRow key={r.id} r={r} idPrefix="mine">
            {r.status === 'requested' && <button type="button" id={`exc-cancel-${r.id}`} className="btn btn-ghost btn-sm" disabled={busy} onClick={() => act(() => mutate('exceptions.cancel', { id: r.id }), 'Request cancelled.')}>Cancel request</button>}
          </ExceptionRow>))}</ul>}
      </AsyncView>
    </>
  );
}

function ExceptionQueue({ state }) {
  const [comments, setComments] = useState({});
  const { busy, act, banner } = useAct(state.reload);
  const decide = (id, decision) => act(() => mutate('exceptions.decide', { id, decision, comment: comments[id] || undefined }), `Exception ${decision === 'approve' ? 'approved' : 'rejected'}.`);
  return (
    <>{banner}
      <AsyncView state={state} emptyIcon="✓" emptyTitle="Nothing to decide">
        {(rows) => <ul className="plain">{rows.map((r) => (
          <ExceptionRow key={r.id} r={r} idPrefix="queue">
            <span className="small muted">as {r.myRoles?.join(' / ')}</span>
            <input id={`exc-comment-${r.id}`} placeholder="Comment (required to reject)" value={comments[r.id] || ''} onChange={(e) => setComments({ ...comments, [r.id]: e.target.value })} style={{ flex: 1 }} />
            <button type="button" id={`exc-reject-${r.id}`} className="btn btn-danger btn-sm" disabled={busy || !comments[r.id]?.trim()} onClick={() => decide(r.id, 'reject')}>Reject</button>
            <button type="button" id={`exc-approve-${r.id}`} className="btn btn-primary btn-sm" disabled={busy} onClick={() => decide(r.id, 'approve')}>Approve</button>
          </ExceptionRow>))}</ul>}
      </AsyncView>
    </>
  );
}

function ExceptionRegister({ documentId, status: fixedStatus }) {
  const [status, setStatus] = useState(fixedStatus || '');
  const s = useApi('exceptions.register', { ...(status ? { status } : {}), ...(documentId ? { documentId } : {}) });
  const { busy, act, banner } = useAct(s.reload);
  return (
    <>{banner}
      {!fixedStatus && (
        <label className="field inline"><span>Status</span>
          <select id="exc-register-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option>{Object.keys(EX_TONE).map((k) => <option key={k}>{k}</option>)}
          </select></label>
      )}
      <AsyncView state={s} emptyIcon="🛂" emptyTitle="No exceptions">
        {(rows) => <ul className="plain">{rows.filter((r) => !fixedStatus || r.status === fixedStatus).map((r) => (
          <ExceptionRow key={r.id} r={r} idPrefix="register">
            {r.status === 'approved' && <button type="button" id={`exc-revoke-${r.id}`} className="btn btn-danger btn-sm" disabled={busy} onClick={() => revokeWith(act, r.id)}>Revoke</button>}
          </ExceptionRow>))}</ul>}
      </AsyncView>
    </>
  );
}

export default function ExceptionsPage() {
  const { isAdmin } = useAuth();
  const queue = useApi('exceptions.queue', {});
  const showQueue = isAdmin || (queue.data?.length ?? 0) > 0;
  const tabs = [['mine', 'My exceptions'], showQueue && ['queue', 'Approval queue'], isAdmin && ['register', 'Register']].filter(Boolean);
  const [tab, setTab] = useState('mine');
  return (
    <section className="fade-in">
      <PageHeader title="Policy exceptions" subtitle="Time-boxed, approved deviations from policy" />
      <div className="toolbar"><div className="segmented" role="tablist">
        {tabs.map(([k, l]) => <button key={k} type="button" role="tab" id={`exc-tab-${k}`} aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
          {l}{k === 'queue' && queue.data?.length ? <span className="tab-count">{queue.data.length}</span> : null}</button>)}
      </div></div>
      {tab === 'mine' ? <MyExceptions /> : tab === 'queue' ? <ExceptionQueue state={queue} /> : <ExceptionRegister />}
    </section>
  );
}

/* ------------------------------- Review cadence ------------------------------- */

function ReviewEditor({ row, onSaved }) {
  const [f, setF] = useState({ reviewCadenceDays: row.cadenceOverridden ? String(row.cadenceDays ?? '') : '', ownerId: row.ownerId || '', backupOwnerId: row.backupOwnerId || '' });
  const { busy, act, banner } = useAct(onSaved);
  const n = Number(f.reviewCadenceDays);
  const bad = f.reviewCadenceDays !== '' && (!Number.isInteger(n) || n < 30 || n > 1825);
  return (
    <details className="small"><summary>Edit cadence &amp; owners</summary>
      {banner}
      <div className="form-grid">
        <label className="field"><span>Cadence days (30–1825, blank = default)</span><input id={`rev-cadence-${row.documentId}`} type="number" min={30} max={1825} value={f.reviewCadenceDays} onChange={(e) => setF({ ...f, reviewCadenceDays: e.target.value })} /></label>
        <label className="field"><span>Owner</span><input id={`rev-owner-${row.documentId}`} value={f.ownerId} onChange={(e) => setF({ ...f, ownerId: e.target.value })} /></label>
        <label className="field"><span>Backup owner</span><input id={`rev-backup-${row.documentId}`} value={f.backupOwnerId} onChange={(e) => setF({ ...f, backupOwnerId: e.target.value })} /></label>
      </div>
      <div className="row-end"><button type="button" id={`rev-save-${row.documentId}`} className="btn btn-secondary btn-sm" disabled={busy || bad}
        onClick={() => act(() => mutate('policies.setReviewCadence', { documentId: row.documentId, reviewCadenceDays: f.reviewCadenceDays === '' ? null : n, ownerId: f.ownerId, backupOwnerId: f.backupOwnerId }), 'Saved.')}>Save</button></div>
    </details>
  );
}

function AttestButton({ documentId, onDone }) {
  const { busy, act, banner } = useAct(onDone);
  const attest = () => {
    const comment = window.prompt('Attest review — no changes needed. Comment (required):');
    if (comment?.trim()) act(() => mutate('policies.attestReview', { documentId, comment: comment.trim() }), 'Review attested.');
  };
  return <>{banner}<button type="button" id={`rev-attest-${documentId}`} className="btn btn-secondary btn-sm" disabled={busy} onClick={attest}>✓ Attest review (no changes)</button></>;
}

function ReviewFacts({ r }) {
  return (
    <div className="tag-row">
      <Chip tone={REVIEW_TONE[r.state] || 'slate'}>{String(r.state || 'unknown').replace('_', ' ')}</Chip>
      <span className="small muted">Every {r.cadenceDays ?? '—'} days{r.cadenceOverridden ? '' : ' (default)'} · owner {r.ownerId || '—'} · backup {r.backupOwnerId || '—'} · last review {fmtDate(r.lastReviewAt)} · next due {fmtDate(r.nextReviewDue)}</span>
    </div>
  );
}

/** Policy-view review section: renders for admins and the owner/backup (backend filters rows). */
export function ReviewPanel({ doc, quiet = false }) {
  const { isAdmin } = useAuth();
  const s = useApi('policies.reviewStatus', { documentId: doc.id });
  const r = s.data?.[0];
  if (quiet && !r) return null;
  if (s.loading) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  if (!r) return <p className="muted">No review schedule (the policy has no published version, or you aren’t its owner).</p>;
  return (
    <div className="panel glass">
      <h2 className="panel-title">Review</h2>
      <ReviewFacts r={r} />
      <AttestButton documentId={doc.id} onDone={s.reload} />
      {isAdmin && <ReviewEditor key={`${r.ownerId}-${r.cadenceDays}`} row={r} onSaved={s.reload} />}
    </div>
  );
}

/** Admin: Settings → Review schedule. */
export function ReviewSchedule() {
  const s = useApi('policies.reviewStatus', {});
  const [f, setF] = useState({ fromUser: '', toUser: '' });
  const { busy, act, banner } = useAct(s.reload);
  return (
    <>
      <div className="panel glass">
        <h2 className="panel-title">Reassign owners</h2>
        <p className="small muted">Move every policy owned or backed up by one person to another (e.g. on departure).</p>
        {banner}
        <div className="form-grid">
          <label className="field"><span>From (email or user id)</span><input id="reassign-from" value={f.fromUser} onChange={(e) => setF({ ...f, fromUser: e.target.value })} /></label>
          <label className="field"><span>To</span><input id="reassign-to" value={f.toUser} onChange={(e) => setF({ ...f, toUser: e.target.value })} /></label>
        </div>
        <div className="row-end"><button type="button" id="reassign-submit" className="btn btn-primary btn-sm" disabled={busy || !f.fromUser.trim() || !f.toUser.trim()}
          onClick={() => act(async () => { const r = await mutate('policies.reassignOwners', f); setF({ fromUser: '', toUser: '' }); alert(`Reassigned ${r.owners} owner and ${r.backups} backup assignment(s).`); }, 'Owners reassigned.')}>Reassign</button></div>
      </div>
      <div className="panel glass">
        <h2 className="panel-title">Review schedule</h2>
        <AsyncView state={s} emptyIcon="🗓" emptyTitle="No published policies">
          {(rows) => (
            <ul className="plain">{rows.map((r) => (
              <li key={r.documentId} className="panel inset">
                <strong>{r.title}</strong> <span className="mono small muted">v{r.versionLabel}</span>
                <ReviewFacts r={r} />
                <ReviewEditor key={`${r.ownerId}-${r.cadenceDays}`} row={r} onSaved={s.reload} />
              </li>))}</ul>
          )}
        </AsyncView>
      </div>
    </>
  );
}

/* ------------------------------- History / archive ------------------------------- */

export function PolicyHistory({ doc }) {
  const h = useApi('library.history', { documentId: doc.id });
  const [date, setDate] = useState('');
  const asOf = useApi('library.versionAsOf', { documentId: doc.id, date }, { skip: !date });
  const v = asOf.data?.version;
  const cur = asOf.data?.current;
  const clauses = useApi('library.clausesAsOf', { documentId: doc.id, asOf: date }, { skip: !date || !v });
  const diff = useApi('lifecycle.diff', { fromVersionId: v?.id, toVersionId: cur?.id }, { skip: !v || !cur || v.id === cur.id });
  return (
    <>
      <div className="panel glass">
        <h2 className="panel-title">Versions in force</h2>
        <AsyncView state={{ ...h, data: h.data?.versions }} emptyIcon="🕰" emptyTitle="No published history">
          {(rows) => (
            <ol className="timeline">{rows.map((r) => (
              <li key={r.id}>
                <div className="tl-head"><strong>v{r.versionLabel}</strong> <Chip>{r.status}</Chip> <span className="small muted">{fmtDate(r.effectiveFrom)} → {r.effectiveTo ? fmtDate(r.effectiveTo) : 'present'} · {r.clauseCount} clauses</span>
                  {!r.viewable && <Chip tone="slate" title="Retired text is restricted to administrators">restricted</Chip>}</div>
                {r.changeSummary && <p className="small">{r.changeSummary}</p>}
              </li>))}</ol>
          )}
        </AsyncView>
      </div>
      <div className="panel glass">
        <h2 className="panel-title">What was in force on…</h2>
        <label className="field inline"><span>Date</span><input id="history-date" type="date" max={today()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
        {date && (asOf.loading ? <Loading /> : asOf.error ? <ErrorBox error={asOf.error} onRetry={asOf.reload} /> : !v ? <p className="muted">No published version was in force on {date}.</p> : (
          <>
            <p className="small">In force on {date}: <strong>v{v.versionLabel}</strong> ({fmtDate(v.effectiveFrom)} → {v.effectiveTo ? fmtDate(v.effectiveTo) : 'present'}){cur && v.id === cur.id ? ' — this is the current version.' : cur ? ` · current is v${cur.versionLabel}` : ''}</p>
            <h3 className="small muted">Text on {date}</h3>
            <AsyncView state={clauses} emptyIcon="§" emptyTitle="No clauses">{(rows) => <ClauseTree clauses={rows} onSelect={() => {}} />}</AsyncView>
            {cur && v.id !== cur.id && (
              <><h3 className="small muted">Redline v{v.versionLabel} → current v{cur.versionLabel}</h3>
                <AsyncView state={diff} emptyTitle="No differences">{(rows) => <DiffView rows={rows} />}</AsyncView></>
            )}
          </>
        ))}
      </div>
    </>
  );
}

/** Admin: approved exceptions for this policy. */
export function DocExceptions({ doc }) {
  return <div className="panel glass"><h2 className="panel-title">Approved exceptions</h2><ExceptionRegister documentId={doc.id} status="approved" /></div>;
}

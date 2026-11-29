import { useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { Chip, fmtDate, today } from '../ui';

const STATUSES = ['not_started', 'designed', 'implemented', 'tested', 'not_applicable'];
const STATUS_TONE = { not_started: 'slate', designed: 'amber', implemented: 'teal', tested: 'green', not_applicable: 'violet' };
const RESULT_TONE = { pass: 'green', fail: 'red', partial: 'amber' };
const daysUntil = (d) => (d ? Math.ceil((Date.parse(String(d).slice(0, 10)) - Date.parse(today())) / 86400000) : null);
const item = { padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.04)' };
const list = { listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 };

function useAct(onDone) {
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ tone: 'green', text: ok }); await onDone?.(); } catch (e) { setMsg({ tone: 'red', text: e.message }); } finally { setBusy(false); }
  };
  return { msg, busy, act, Banner: () => (msg ? <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div> : null) };
}

export function ImplementationTab({ controlId, data, reload }) {
  const impl = data.implementation;
  const [f, setF] = useState({ status: impl.status, ownerId: impl.ownerId || '', justification: impl.justification || '', notes: impl.notes || '' });
  const { busy, act, Banner } = useAct(reload);
  const naBad = f.status === 'not_applicable' && f.justification.trim().length < 10;
  return (
    <section>
      <div className="tag-row">
        <Chip tone={STATUS_TONE[impl.status]}>{impl.status.replace('_', ' ')}</Chip>
        <Chip tone={impl.operatingEffectively ? 'green' : 'slate'}>{impl.operatingEffectively ? 'operating effectively' : 'not yet effective'}</Chip>
        {impl.nextTestDue && <span className="small muted">Next test due {fmtDate(impl.nextTestDue)}</span>}
      </div>
      {impl.updatedAt && <p className="small muted">Updated {fmtDate(impl.updatedAt)} by {impl.updatedBy}</p>}
      <Banner />
      {data.canEdit ? (
        <div className="form-grid">
          <label className="field"><span>Status</span>
            <select id="impl-status" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
              {STATUSES.map((s) => <option key={s} value={s} disabled={s === 'tested' && impl.status !== 'tested'}>{s.replace('_', ' ')}{s === 'tested' && impl.status !== 'tested' ? ' (set by a passing test)' : ''}</option>)}
            </select>
          </label>
          <label className="field"><span>Owner (email or user id)</span><input id="impl-owner" value={f.ownerId} onChange={(e) => setF({ ...f, ownerId: e.target.value })} /></label>
          <label className="field span-2"><span>Justification{f.status === 'not_applicable' ? ' (required, ≥10 chars)' : ''}</span>
            <textarea id="impl-justification" rows={2} value={f.justification} onChange={(e) => setF({ ...f, justification: e.target.value })} /></label>
          <label className="field span-2"><span>Notes</span><textarea id="impl-notes" rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
          <div className="row-end span-2">
            <button type="button" id="impl-save" className="btn btn-primary btn-sm" disabled={busy || naBad}
              onClick={() => act(() => mutate('implementation.update', { controlId, ...f }), 'Implementation saved.')}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      ) : (
        <dl className="small">
          <dt className="muted">Owner</dt><dd>{impl.ownerId || '—'}</dd>
          {impl.justification && <><dt className="muted">Justification</dt><dd>{impl.justification}</dd></>}
          {impl.notes && <><dt className="muted">Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{impl.notes}</dd></>}
        </dl>
      )}
    </section>
  );
}

export function EvidenceTab({ controlId, data, reload }) {
  const [mode, setMode] = useState('link');
  const [f, setF] = useState({ title: '', uri: '', description: '', expiresAt: '' });
  const [file, setFile] = useState(null);
  const { busy, act, Banner } = useAct(reload);
  const reset = () => { setF({ title: '', uri: '', description: '', expiresAt: '' }); setFile(null); };
  const addLink = () => act(async () => { await mutate('evidence.addLink', { controlId, ...f, expiresAt: f.expiresAt || undefined }); reset(); }, 'Link added.');
  const upload = () => act(async () => {
    const contentType = file.type || 'application/octet-stream';
    const r = await mutate('evidence.requestUpload', { controlId, fileName: file.name, contentType, size: file.size, title: f.title || undefined, description: f.description || undefined, expiresAt: f.expiresAt || undefined });
    const put = await fetch(r.uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': r.contentType || contentType, ...(r.headers || {}) } });
    if (!put.ok) throw new Error(`Upload failed (${put.status})`);
    await mutate('evidence.confirmUpload', { evidenceId: r.evidenceId });
    reset();
  }, 'File uploaded.');
  const download = async (id) => {
    try { const { url } = await callApi('evidence.downloadUrl', { evidenceId: id }); window.open(url, '_blank', 'noopener'); } catch (e) { alert(e.message); }
  };
  const remove = (id) => {
    const reason = window.prompt('Reason for removing this evidence (kept in the audit trail):');
    if (reason?.trim()) act(() => mutate('evidence.remove', { evidenceId: id, reason: reason.trim() }), 'Evidence removed.');
  };
  return (
    <section>
      <Banner />
      {data.evidence.length ? (
        <ul style={list}>
          {data.evidence.map((e) => {
            const d = daysUntil(e.expiresAt);
            return (
              <li key={e.id} style={item}>
                <div className="tag-row" style={{ margin: 0 }}>
                  <span aria-hidden="true">{e.kind === 'link' ? '🔗' : '📎'}</span><strong>{e.title || e.fileName}</strong>
                  {e.status !== 'active' && <Chip tone="amber">{e.status.replace('_', ' ')}</Chip>}
                  {d != null && d < 0 && <Chip tone="red">expired</Chip>}
                  {d != null && d >= 0 && d <= 30 && <Chip tone="amber">expiring soon</Chip>}
                </div>
                {e.description && <div className="small muted">{e.description}</div>}
                <div className="small muted">Collected {fmtDate(e.collectedAt)} by {e.collectedBy}{e.expiresAt ? ` · expires ${fmtDate(e.expiresAt)}` : ''}{e.sizeBytes ? ` · ${Math.ceil(e.sizeBytes / 1024)} KB` : ''}</div>
                <div className="row-end">
                  <button type="button" id={`ev-open-${e.id}`} className="btn btn-ghost btn-sm" disabled={e.status !== 'active'} onClick={() => download(e.id)}>{e.kind === 'link' ? 'Open' : 'Download'}</button>
                  {data.canEdit && <button type="button" id={`ev-remove-${e.id}`} className="btn btn-danger btn-sm" disabled={busy} onClick={() => remove(e.id)}>Remove</button>}
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p className="muted">No evidence yet.</p>}
      {data.canAddEvidence && (
        <div className="panel inset" style={{ marginTop: 12 }}>
          <div className="segmented small" role="tablist">
            <button type="button" role="tab" id="ev-mode-link" aria-selected={mode === 'link'} className={mode === 'link' ? 'active' : ''} onClick={() => setMode('link')}>🔗 Link</button>
            <button type="button" role="tab" id="ev-mode-file" aria-selected={mode === 'file'} className={mode === 'file' ? 'active' : ''} onClick={() => setMode('file')}>📎 File</button>
          </div>
          <div className="form-grid">
            <label className="field span-2"><span>Title{mode === 'link' ? '' : ' (optional)'}</span><input id="ev-title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
            {mode === 'link'
              ? <label className="field span-2"><span>URL</span><input id="ev-uri" type="url" placeholder="https://…" value={f.uri} onChange={(e) => setF({ ...f, uri: e.target.value })} /></label>
              : <label className="field span-2"><span>File</span><input id="ev-file" type="file" onChange={(e) => setFile(e.target.files?.[0] || null)} /></label>}
            <label className="field"><span>Expires</span><input id="ev-expires" type="date" min={today()} value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} /></label>
            <label className="field"><span>Description</span><input id="ev-desc" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          </div>
          <div className="row-end">
            {mode === 'link'
              ? <button type="button" id="ev-add-link" className="btn btn-primary btn-sm" disabled={busy || !f.title.trim() || !f.uri.trim()} onClick={addLink}>Add link</button>
              : <button type="button" id="ev-upload" className="btn btn-primary btn-sm" disabled={busy || !file} onClick={upload}>{busy ? 'Uploading…' : 'Upload'}</button>}
          </div>
        </div>
      )}
    </section>
  );
}

export function TestsTab({ controlId, data, reload }) {
  const [f, setF] = useState({ procedure: '', result: 'pass', notes: '', nextDue: '', evidenceIds: [] });
  const { busy, act, Banner } = useAct(reload);
  const active = data.evidence.filter((e) => e.status === 'active');
  const toggle = (id) => setF((x) => ({ ...x, evidenceIds: x.evidenceIds.includes(id) ? x.evidenceIds.filter((i) => i !== id) : [...x.evidenceIds, id] }));
  const record = () => act(async () => {
    await mutate('controlTests.record', { controlId, ...f, nextDue: f.nextDue || undefined });
    setF({ procedure: '', result: 'pass', notes: '', nextDue: '', evidenceIds: [] });
  }, 'Test recorded.');
  return (
    <section>
      <Banner />
      {data.canEdit && (data.canTest ? (
        <div className="panel inset">
          <div className="form-grid">
            <label className="field span-2"><span>Procedure</span><textarea id="test-procedure" rows={3} value={f.procedure} onChange={(e) => setF({ ...f, procedure: e.target.value })} /></label>
            <label className="field"><span>Result</span>
              <select id="test-result" value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })}>{['pass', 'fail', 'partial'].map((r) => <option key={r}>{r}</option>)}</select></label>
            <label className="field"><span>Next due</span><input id="test-next-due" type="date" min={today()} value={f.nextDue} onChange={(e) => setF({ ...f, nextDue: e.target.value })} /></label>
            <label className="field span-2"><span>Notes</span><input id="test-notes" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
          </div>
          {active.length > 0 && (
            <div className="small"><span className="muted">Evidence reviewed:</span>
              {active.map((e) => <label key={e.id} className="check"><input type="checkbox" id={`test-ev-${e.id}`} checked={f.evidenceIds.includes(e.id)} onChange={() => toggle(e.id)} /> {e.title || e.fileName}</label>)}
            </div>
          )}
          <div className="row-end"><button type="button" id="test-record" className="btn btn-primary btn-sm" disabled={busy || !f.procedure.trim()} onClick={record}>{busy ? 'Recording…' : 'Record test'}</button></div>
        </div>
      ) : <div className="banner banner-slate">Separation of duties: the control owner can’t test their own control. Ask another admin to record the test.</div>)}
      <h3 className="panel-title" style={{ marginTop: 12 }}>History ({data.tests.length})</h3>
      {data.tests.length ? (
        <ol className="timeline">
          {data.tests.map((t) => (
            <li key={t.id}>
              <div className="tl-head"><Chip tone={RESULT_TONE[t.result]}>{t.result}</Chip> <span className="small muted">{fmtDate(t.testedAt)} · {t.testerEmail || t.testerId}{t.nextDue ? ` · next due ${fmtDate(t.nextDue)}` : ''}</span></div>
              <div className="small" style={{ whiteSpace: 'pre-wrap' }}>{t.procedure}</div>
              {t.notes && <div className="small muted">{t.notes}</div>}
              {t.evidenceIds?.length > 0 && <div className="small muted">{t.evidenceIds.length} evidence item(s) referenced</div>}
            </li>
          ))}
        </ol>
      ) : <p className="muted">No tests recorded.</p>}
    </section>
  );
}

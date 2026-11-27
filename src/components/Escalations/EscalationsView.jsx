import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, Drawer, fmtDate } from '../ui';
import { ConfidenceBadge } from '../Chat/ChatMessage';

const STATUSES = ['open', 'in_progress', 'resolved', 'dismissed'];

function EscalationDetail({ esc, onClose, onSaved }) {
  const [f, setF] = useState({ status: esc.status || 'open', assignee: esc.assignee || '', resolution: esc.resolution || '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await mutate('escalations.update', { id: esc.id, ...f });
      onSaved();
    } catch (e2) {
      setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer open onClose={onClose} title="Escalation detail" id="escalation-drawer">
      <p className="clause-full">{esc.question}</p>
      <div className="tag-row"><Chip>{esc.status}</Chip>{esc.reason && <Chip tone="violet">{esc.reason}</Chip>}<span className="small muted">{esc.user_id || esc.userId || ''} · {fmtDate(esc.createdAt || esc.created_at)}</span></div>
      {(esc.qa_answer || esc.qa?.answer) && (<><h3>Bot answer {(esc.qa_confidence ?? esc.qa?.confidence) != null && <ConfidenceBadge value={esc.qa_confidence ?? esc.qa?.confidence} />}</h3><p className="small">{esc.qa_answer || esc.qa?.answer}</p></>)}
      <form className="form-grid" onSubmit={save}>
        <label className="field"><span>Status</span>
          <select id="esc-status" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
        </label>
        <label className="field"><span>Assignee</span><input id="esc-assignee" value={f.assignee} onChange={(e) => setF({ ...f, assignee: e.target.value })} placeholder="hr@company.com" /></label>
        <label className="field span-2"><span>Resolution</span><textarea id="esc-resolution" rows={5} value={f.resolution} onChange={(e) => setF({ ...f, resolution: e.target.value })} /></label>
        {err && <div className="banner banner-red span-2">{err}</div>}
        <div className="span-2 row-end"><button type="submit" id="esc-save" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
      </form>
    </Drawer>
  );
}

function AuditLog() {
  const log = useApi('escalations.auditLog', { limit: 100 });
  return (
    <AsyncView state={log} emptyTitle="No audit entries">
      {(rows) => (
        <div className="panel glass table-scroll">
          <table className="table">
            <thead><tr><th>When</th><th>User</th><th>Question</th><th>Confidence</th><th>As of</th><th>Clause versions</th><th>Escalated</th></tr></thead>
            <tbody>
              {rows.map((r, i) => {
                const cv = r.clauseVersionIds || r.clause_version_ids || r.citedClauseVersions || [];
                return (
                  <tr key={r.id || i}>
                    <td className="small nowrap">{fmtDate(r.createdAt || r.created_at)}</td>
                    <td className="small">{r.userEmail || r.user_email || r.userId || r.user_id}</td>
                    <td>{r.question}</td>
                    <td><ConfidenceBadge value={r.confidence} /></td>
                    <td className="small">{fmtDate(r.asOf || r.as_of)}</td>
                    <td className="mono small">{Array.isArray(cv) ? cv.map((x) => String(x).slice(0, 8)).join(', ') : String(cv)}</td>
                    <td>{r.escalated ? <Chip tone="amber">yes</Chip> : <Chip>no</Chip>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </AsyncView>
  );
}

export function EscalationsView() {
  const [tab, setTab] = useState('tickets');
  const [status, setStatus] = useState('');
  const list = useApi('escalations.list', { status: status || undefined }, { skip: tab !== 'tickets' });
  const [sel, setSel] = useState(null);

  return (
    <section className="fade-in">
      <PageHeader title="Escalations" subtitle="HR follow-ups and answer audit trail" />
      <div className="toolbar">
        <div className="segmented" role="tablist">
          <button type="button" role="tab" id="esc-tab-tickets" aria-selected={tab === 'tickets'} className={tab === 'tickets' ? 'active' : ''} onClick={() => setTab('tickets')}>Tickets</button>
          <button type="button" role="tab" id="esc-tab-audit" aria-selected={tab === 'audit'} className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}>Audit log</button>
        </div>
        {tab === 'tickets' && (
          <div className="segmented small" aria-label="Status filter">
            {['', ...STATUSES].map((s) => (
              <button key={s || 'all'} type="button" id={`esc-filter-${s || 'all'}`} className={status === s ? 'active' : ''} onClick={() => setStatus(s)}>{s || 'all'}</button>
            ))}
          </div>
        )}
      </div>
      {tab === 'tickets' ? (
        <AsyncView state={list} emptyTitle="No escalations" emptyIcon="🎉">
          {(rows) => (
            <div className="panel glass table-scroll">
              <table className="table hover">
                <thead><tr><th>Created</th><th>Question</th><th>Reason</th><th>Status</th><th>Assignee</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} id={`esc-row-${r.id}`} tabIndex={0} onClick={() => setSel(r)} onKeyDown={(e) => e.key === 'Enter' && setSel(r)}>
                      <td className="small nowrap">{fmtDate(r.createdAt || r.created_at)}</td>
                      <td>{r.question}</td>
                      <td className="small">{r.reason}</td>
                      <td><Chip>{r.status}</Chip></td>
                      <td className="small">{r.assignee || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </AsyncView>
      ) : <AuditLog />}
      {sel && <EscalationDetail esc={sel} onClose={() => setSel(null)} onSaved={() => { setSel(null); list.reload(); }} />}
    </section>
  );
}

export default EscalationsView;

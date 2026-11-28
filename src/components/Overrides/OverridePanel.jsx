import { useEffect, useMemo, useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, Chip, fmtDate } from '../ui';

export const KIND_LABEL = {
  approve_over_chain: 'Approve over review chain',
  chain_override: 'Override approval chain',
  waive_ai_stages: 'Waive AI-draft stages',
  sensitivity_downgrade: 'Lower sensitivity',
  backdate: 'Backdate effective date',
  notice_waiver: 'Waive change-notice period',
};
const TONE = { pending: 'amber', approved: 'green', rejected: 'red', consumed: 'indigo', cancelled: 'slate' };

const matches = (o, kind, t) => o.kind === kind
  && (!t.versionId || o.versionId === t.versionId)
  && (!t.documentId || !o.documentId || o.documentId === t.documentId)
  && (!t.requestId || o.requestId === t.requestId);

/**
 * Second-admin override for one action. Lets an admin request it (with reason) and shows its status.
 * When an approved override exists, calls onApproved(id) so the caller can pass overrideId(s).
 */
export function OverrideRequestBox({ kind, target, params, idPrefix = 'ovr', onApproved }) {
  const list = useApi('overrides.list', { status: 'all' });
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const mine = useMemo(() => (list.data || []).filter((o) => matches(o, kind, target) && ['pending', 'approved'].includes(o.status)), [list.data, kind, target]);
  const approved = mine.find((o) => o.status === 'approved');
  useEffect(() => { onApproved?.(approved?.id ?? null); }, [approved?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const request = async () => {
    setBusy(true); setErr('');
    try { await mutate('overrides.request', { kind, ...target, params, reason }); setReason(''); await list.reload(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="panel inset" id={`${idPrefix}-box`}>
      <p className="small muted" style={{ marginTop: 0 }}>🔐 <strong>{KIND_LABEL[kind]}</strong> needs a second, different admin to approve it (separation of duties). Requests and decisions are recorded in the tamper-evident audit trail.</p>
      {mine.map((o) => (
        <div key={o.id} className="tag-row small">
          <Chip tone={TONE[o.status]}>{o.status}</Chip>
          <span>{o.reason}</span>
          <span className="muted">· by {o.requestedBy}{o.decidedBy ? ` · approved by ${o.decidedBy}` : ''} · {fmtDate(o.createdAt)}</span>
        </div>
      ))}
      {!mine.length && (
        <div className="tag-row" style={{ margin: 0 }}>
          <input id={`${idPrefix}-reason`} placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} style={{ flex: 1 }} />
          <button type="button" id={`${idPrefix}-request`} className="btn btn-secondary btn-sm" disabled={busy || !reason.trim()} onClick={request}>{busy ? 'Requesting…' : 'Request approval'}</button>
        </div>
      )}
      {mine.some((o) => o.status === 'pending') && <p className="small muted">Waiting for another admin (Reviews → Override requests). <button type="button" className="btn btn-ghost btn-sm" id={`${idPrefix}-refresh`} onClick={list.reload}>Refresh</button></p>}
      {err && <div className="banner banner-red">{err}</div>}
    </div>
  );
}

/** Pending override requests; admins approve/reject those they did not raise. */
export function OverridesQueue() {
  const list = useApi('overrides.list', { status: 'pending' });
  const [err, setErr] = useState('');
  const decide = async (id, decision) => {
    setErr('');
    try { await mutate('overrides.decide', { id, decision }); list.reload(); } catch (e) { setErr(e.message); }
  };
  const rows = list.data || [];
  if (!rows.length) return null;
  return (
    <div className="panel glass" id="overrides-queue" style={{ marginBottom: 16 }}>
      <h2 className="panel-title">🔐 Override requests <Chip tone="amber">{rows.length}</Chip></h2>
      {err && <div className="banner banner-red">{err}</div>}
      <table className="table">
        <thead><tr><th>Action</th><th>Policy</th><th>Reason</th><th>Requested</th><th /></tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id} id={`ovr-row-${o.id}`}>
              <td>{KIND_LABEL[o.kind] || o.kind}{o.params?.tier !== undefined && <span className="small muted"> → {o.params.tier ?? 'system'}</span>}{o.params?.effectiveFrom && <span className="small muted"> → {o.params.effectiveFrom}</span>}</td>
              <td>{o.title || '—'}{o.versionLabel && <span className="muted"> v{o.versionLabel}</span>}</td>
              <td className="small">{o.reason}</td>
              <td className="small muted nowrap">{o.requestedBy}<br />{fmtDate(o.createdAt)}</td>
              <td className="nowrap">
                {o.canDecide ? (
                  <>
                    <button type="button" id={`ovr-approve-${o.id}`} className="btn btn-primary btn-sm" onClick={() => decide(o.id, 'approve')}>Approve</button>{' '}
                    <button type="button" id={`ovr-reject-${o.id}`} className="btn btn-ghost btn-sm" onClick={() => decide(o.id, 'reject')}>Reject</button>
                  </>
                ) : <span className="small muted">needs another admin</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, Modal, fmtDate } from '../ui';
import { ReviewDetail, TierChip, ChainProgress } from './ReviewParts';
import { ChainEditor } from '../Settings/ChainEditor';
import { OverrideRequestBox, OverridesQueue } from '../Overrides/OverridePanel';

const toTemplate = (chain = []) => chain.map((s) => ({ name: s.name, kind: s.kind, quorum: s.quorum, ...(s.kind === 'roles' ? { roles: s.slots.map((x) => x.slot.replace(/^role:/, '')) } : {}) }));

function OverrideModal({ request, onClose, onDone }) {
  const [stages, setStages] = useState(() => toTemplate(request?.chain));
  const [overrideId, setOverrideId] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setErr('');
    try { await mutate('reviews.overrideChain', { requestId: request.id, stages, overrideId }); onDone(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal open={!!request} onClose={onClose} title="Override approval chain" id="override-modal">
      <p className="small muted">Replaces the chain for this review and restarts it at stage 1. The stages below are fixed when you request approval.</p>
      {err && <div className="banner banner-red">{err}</div>}
      <ChainEditor value={stages} onChange={setStages} idPrefix="ovr" />
      {request && <OverrideRequestBox kind="chain_override" target={{ requestId: request.id }} params={{ stages }} idPrefix="ovr-chain" onApproved={setOverrideId} />}
      <div className="row-end"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button type="button" id="ovr-save" className="btn btn-primary" disabled={busy || !overrideId || !stages.length} onClick={save}>Apply approved override</button></div>
    </Modal>
  );
}

/** Admin: all reviews in flight, with stage progress and chain override. */
export default function ReviewsAdmin() {
  const [status, setStatus] = useState('open');
  const list = useApi('reviews.listOpen', { status });
  const [open, setOpen] = useState(null);
  const [ovr, setOvr] = useState(null);

  if (open) {
    return (
      <section className="fade-in">
        <PageHeader title="Review" subtitle="Stage progress, clause comments and decisions">
          <button type="button" id="admin-review-back" className="btn btn-ghost" onClick={() => { setOpen(null); list.reload(); }}>← All reviews</button>
          {open.status === 'open' && <button type="button" id="admin-review-override" className="btn btn-secondary" onClick={() => setOvr(open)}>⇄ Override chain</button>}
        </PageHeader>
        <ReviewDetail key={open.id + (ovr ? '1' : '0')} requestId={open.id} />
        <OverrideModal request={ovr} onClose={() => setOvr(null)} onDone={() => { setOvr(null); setOpen({ ...open }); }} />
      </section>
    );
  }

  return (
    <section className="fade-in">
      <PageHeader title="Reviews" subtitle="Every policy moving through approval">
        <div className="segmented" role="tablist">
          {['open', 'approved', 'returned', 'overridden', 'all'].map((s) => (
            <button key={s} type="button" role="tab" id={`reviews-tab-${s}`} aria-selected={status === s} className={status === s ? 'active' : ''} onClick={() => setStatus(s)}>{s}</button>
          ))}
        </div>
      </PageHeader>
      <OverridesQueue />
      <AsyncView state={list} emptyIcon="🗂" emptyTitle="No reviews" empty="Submitted drafts will appear here.">
        {(rows) => (
          <div className="review-list">
            {rows.map((r) => (
              <button type="button" key={r.id} id={`req-${r.id}`} className="panel glass review-row" onClick={() => setOpen(r)}>
                <div className="editor-head">
                  <div><strong>{r.title}</strong> <span className="muted">v{r.versionLabel}</span> <TierChip tier={r.tier} /> <Chip>{r.status}</Chip></div>
                  <span className="small muted">{fmtDate(r.createdAt)} · {r.submittedBy}</span>
                </div>
                <ChainProgress chain={r.chain} currentStage={r.currentStage} status={r.status} tasks={r.tasks} />
              </button>
            ))}
          </div>
        )}
      </AsyncView>
    </section>
  );
}

import { useState } from 'react';
import { useApi, PageHeader, AsyncView, Chip, fmtDate } from '../ui';
import { ReviewDetail, TierChip } from './ReviewParts';

/** Reviewer persona: my queue of open tasks -> review detail. */
export default function MyReviews() {
  const queue = useApi('reviews.myQueue', {});
  const [open, setOpen] = useState(null);

  if (open) {
    return (
      <section className="fade-in">
        <PageHeader title="Review" subtitle="Read the policy, comment on clauses, and record your decision">
          <button type="button" id="review-back" className="btn btn-ghost" onClick={() => { setOpen(null); queue.reload(); }}>← My reviews</button>
        </PageHeader>
        <ReviewDetail requestId={open} />
      </section>
    );
  }
  return (
    <section className="fade-in">
      <PageHeader title="My Reviews" subtitle="Policies waiting on your sign-off" >
        <button type="button" id="queue-refresh" className="btn btn-ghost" onClick={queue.reload}>↻ Refresh</button>
      </PageHeader>
      <AsyncView state={queue} emptyIcon="🎉" emptyTitle="You're all caught up" empty="No policies are waiting on you right now.">
        {(rows) => (
          <div className="card-grid">
            {rows.map((t) => (
              <button type="button" key={t.taskId} id={`task-${t.taskId}`} className="doc-card glass review-card" onClick={() => setOpen(t.requestId)}>
                <div className="doc-card-top"><span className="doc-icon" aria-hidden="true">📝</span><TierChip tier={t.tier} /></div>
                <h2 className="doc-title">{t.title}</h2>
                <p className="muted small">v{t.versionLabel} · {t.department || 'General'}</p>
                <div className="tag-row"><Chip tone="indigo">Stage {t.stage + 1}: {t.chain?.[t.stage]?.name}</Chip><Chip tone="violet">{t.label}</Chip></div>
                <p className="small muted">Waiting since {fmtDate(t.createdAt)}</p>
              </button>
            ))}
          </div>
        )}
      </AsyncView>
    </section>
  );
}

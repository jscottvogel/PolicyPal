import { useMemo, useState } from 'react';
import { mutate } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useApi, AsyncView, Chip, fmtDate } from '../ui';
import { ImpactPanel } from '../Library/ImpactPanel';
import { ToneScore, ToneSuggestions } from '../Authoring/TonePanel';

export const TIER_TONE = { low: 'green', standard: 'teal', high: 'amber', critical: 'red' };
const TASK_TONE = { open: 'indigo', approved: 'green', changes: 'amber', rejected: 'red', superseded: 'slate' };

export function TierChip({ tier, overridden }) {
  if (!tier) return null;
  return <Chip tone={TIER_TONE[tier] || 'slate'} title={overridden ? 'Admin override' : 'System-derived'}>{tier}{overridden ? ' ✱' : ''}</Chip>;
}

/** Horizontal stage tracker for a review chain snapshot. */
export function ChainProgress({ chain = [], currentStage = 0, status = 'open', tasks = [] }) {
  return (
    <ol className="stage-chain" aria-label="Approval chain">
      {chain.map((s, i) => {
        const st = status !== 'open' ? (status === 'approved' || status === 'overridden' ? 'done' : 'todo')
          : i < currentStage ? 'done' : i === currentStage ? 'current' : 'todo';
        const live = tasks.filter((t) => t.stage === i && t.status !== 'superseded');
        return (
          <li key={i} className={`stage stage-${st}`}>
            <span className="stage-dot" aria-hidden="true">{st === 'done' ? '✓' : i + 1}</span>
            <div className="stage-body">
              <strong>{s.name}</strong>
              <span className="small muted">{s.quorum === 'any' ? 'any one' : 'all'} · {s.slots.length} slot{s.slots.length === 1 ? '' : 's'}</span>
              <div className="tag-row">
                {s.slots.map((sl) => {
                  const t = live.find((x) => x.slot === sl.slot);
                  return <Chip key={sl.slot} tone={t ? TASK_TONE[t.status] : 'slate'} title={(sl.assignees || []).join(', ') || 'Any admin'}>{sl.label}{t && t.status !== 'open' ? ` · ${t.status}` : ''}</Chip>;
                })}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Full review detail: chain, clause-by-clause reading with inline comments, and the decision box
 * for any open task the current user can act on.
 */
export function ReviewDetail({ requestId, versionId, onDecided }) {
  const { refreshReviews } = useAuth();
  const state = useApi('reviews.getRequest', requestId ? { id: requestId } : { versionId }, { skip: !requestId && !versionId });
  const [clauseId, setClauseId] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);

  const r = state.data;
  const byClause = useMemo(() => {
    const m = new Map();
    for (const c of r?.comments || []) { const k = c.clauseId || ''; if (!m.has(k)) m.set(k, []); m.get(k).push(c); }
    return m;
  }, [r]);

  const act = async (label, fn) => {
    setBusy(label); setMsg(null);
    try {
      const out = await fn();
      setMsg({ tone: 'green', text: `${label} recorded${out?.outcome ? ` — ${out.outcome.replace(/_/g, ' ')}` : ''}.` });
      setComment('');
      state.reload(); refreshReviews(); onDecided?.(out);
    } catch (e) { setMsg({ tone: 'red', text: e.message }); } finally { setBusy(''); }
  };
  const decide = (decision) => act(decision === 'approve' ? 'Approval' : decision === 'changes' ? 'Change request' : 'Rejection',
    () => mutate('reviews.decide', { taskId: r.myTasks[0], decision, comment: comment || undefined, clauseId: clauseId || undefined }));
  const addComment = () => act('Comment', () => mutate('reviews.comment', { requestId: r.id, clauseId: clauseId || undefined, body: comment }));

  return (
    <AsyncView state={state} emptyTitle="No review for this version" emptyIcon="🗂">
      {() => (
        <div className="review-detail fade-in">
          <div className="panel glass">
            <div className="editor-head">
              <div>
                <strong>{r.title}</strong> <span className="muted">v{r.versionLabel}</span>{' '}
                <TierChip tier={r.tier} /> <Chip>{r.status}</Chip>
                {r.chainOverride && <Chip tone="amber" title={r.overrideReason}>chain override</Chip>}
                {r.origin === 'ai' && <Chip tone="violet" title="AI-drafted: includes Tone & Style and Legal stages">✨ AI draft</Chip>}
                {r.kind === 'refresh' && <Chip tone="amber">↻ tone refresh</Chip>}
              </div>
              <span className="small muted">Submitted {fmtDate(r.createdAt)} by {r.submittedBy}</span>
            </div>
            {r.areas?.length > 0 && <div className="tag-row"><span className="small muted">Areas</span>{r.areas.map((a) => <Chip key={a} tone="violet">{a}</Chip>)}</div>}
            <ChainProgress chain={r.chain} currentStage={r.currentStage} status={r.status} tasks={r.tasks} />
            {r.kind === 'refresh' && r.attachments && (
              <div className="panel inset">
                <h3 className="small muted">Tone re-evaluation (profile v{r.attachments.profileVersion})</h3>
                <ToneScore score={r.attachments.score} threshold={r.attachments.threshold} />
                {r.attachments.summary && <p className="small">{r.attachments.summary}</p>}
                <p className="small muted">Approve to confirm the published text stays as-is, or request changes to send it back to the owner for a new draft.</p>
                <details className="small"><summary>Clause suggestions ({r.attachments.suggestions?.length || 0})</summary><ToneSuggestions items={r.attachments.suggestions} limit={30} /></details>
              </div>
            )}
          </div>

          <div className="editor-layout">
            <div className="panel glass">
              <h2 className="panel-title">Policy text <span className="small muted">— select a clause to comment on it</span></h2>
              <ul className="review-clauses">
                {(r.clauses || []).filter((c) => c.nodeType !== 'list').map((c) => {
                  const cs = byClause.get(c.clauseId) || [];
                  return (
                    <li key={c.clauseId} className={`review-clause ${clauseId === c.clauseId ? 'selected' : ''} depth-${Math.min(c.depth ?? 0, 3)}`}>
                      <button type="button" id={`rc-${c.clauseId}`} className="review-clause-btn" onClick={() => setClauseId(clauseId === c.clauseId ? '' : c.clauseId)}>
                        <span className="clause-num mono">{c.num || c.eid}</span>
                        <span>{c.heading && <strong>{c.heading} </strong>}{c.nodeType !== 'section' && c.text}</span>
                        {cs.length > 0 && <Chip tone="amber">💬 {cs.length}</Chip>}
                      </button>
                      {cs.length > 0 && (
                        <ul className="clause-comments">
                          {cs.map((x) => <li key={x.id}><span className="small muted">{x.author} · {fmtDate(x.createdAt)}</span><p>{x.body}</p></li>)}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
            <aside className="editor-side">
              <div className="panel glass">
                <h2 className="panel-title">{r.myTasks?.length ? 'Your decision' : 'Comment'}</h2>
                {msg && <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div>}
                {clauseId ? (
                  <div className="banner banner-indigo">On clause <span className="mono">{r.clauses.find((c) => c.clauseId === clauseId)?.eid}</span> <button type="button" id="rc-clear" className="link" onClick={() => setClauseId('')}>clear</button></div>
                ) : <p className="small muted">General comment (no clause selected).</p>}
                <label className="field"><span>Comment</span>
                  <textarea id="review-comment" rows={4} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Required for changes or rejection" />
                </label>
                {r.status === 'open' && r.myTasks?.length > 0 ? (
                  <>
                    <button type="button" id="review-approve" className="btn btn-primary full" disabled={!!busy} onClick={() => decide('approve')}>✓ Approve</button>
                    <div className="btn-grid">
                      <button type="button" id="review-changes" className="btn btn-secondary" disabled={!!busy || !comment.trim()} onClick={() => decide('changes')}>Request changes</button>
                      <button type="button" id="review-reject" className="btn btn-danger" disabled={!!busy || !comment.trim()} onClick={() => decide('reject')}>Reject</button>
                    </div>
                    <p className="small muted">Changes or rejection send the policy back one stage{r.currentStage === 0 ? ' — to the author as a draft' : ''}.</p>
                  </>
                ) : (
                  r.status === 'open' && <p className="small muted">You have no open task at this stage.</p>
                )}
                <button type="button" id="review-add-comment" className="btn btn-ghost full" disabled={!!busy || !comment.trim()} onClick={addComment}>💬 Add comment only</button>
              </div>
              <div className="panel glass">
                <h2 className="panel-title">Activity</h2>
                <ol className="timeline">
                  {(r.events || []).slice(-12).map((e) => (
                    <li key={e.id}><div className="tl-head"><Chip>{e.event}</Chip><span className="small muted">{fmtDate(e.createdAt)}</span></div><div className="small">{e.actor}{e.comment ? ` — ${e.comment}` : ''}</div></li>
                  ))}
                </ol>
              </div>
            </aside>
          </div>
          <ImpactPanel versionId={r.versionId} clauseId={clauseId || undefined} clauseLabel={r.clauses.find((c) => c.clauseId === clauseId)?.eid} onClearClause={() => setClauseId('')} />
        </div>
      )}
    </AsyncView>
  );
}

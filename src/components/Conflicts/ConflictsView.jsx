import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, fmtDate } from '../ui';

const pick = (o, ...keys) => keys.map((k) => o?.[k]).find((v) => v != null);

export function ConflictsView() {
  const [status, setStatus] = useState('open');
  const list = useApi('lifecycle.listConflicts', { status: status || undefined });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);

  const detect = async () => {
    setBusy('detect');
    setMsg(null);
    try {
      const r = await mutate('lifecycle.detectConflicts', {});
      setMsg({ tone: 'green', text: `Detection complete — ${Array.isArray(r?.findings) ? r.findings.length : (r?.findings ?? 0)} finding(s), ${r?.contradictions ?? 0} contradiction(s) from ${r?.candidates ?? 0} candidate(s).` });
      list.reload();
    } catch (e) {
      setMsg({ tone: 'red', text: e.message });
    } finally {
      setBusy('');
    }
  };
  const resolve = async (id, resolution) => {
    setBusy(id);
    try {
      await mutate('lifecycle.resolveConflict', { id, status: resolution });
      list.reload();
    } catch (e) {
      setMsg({ tone: 'red', text: e.message });
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="fade-in">
      <PageHeader title="Conflicts" subtitle="Contradictions detected between clauses across the corpus">
        <select id="conflict-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option><option value="confirmed">Confirmed</option><option value="dismissed">Dismissed</option><option value="">All</option>
        </select>
        <button type="button" id="detect-conflicts" className="btn btn-primary" onClick={detect} disabled={!!busy}>{busy === 'detect' ? 'Scanning…' : '⚡ Detect conflicts'}</button>
      </PageHeader>
      {msg && <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div>}
      <AsyncView state={list} emptyTitle="No conflicts found" emptyIcon="✓" empty="Run detection to scan for contradictions.">
        {(rows) => (
          <ul className="conflict-list">
            {rows.map((f) => {
              const a = { docTitle: f.docA, eid: f.eidA, text: f.textA }, b = { docTitle: f.docB, eid: f.eidB, text: f.textB };
              return (
                <li key={f.id} className="panel glass conflict">
                  <div className="conflict-head">
                    <Chip>{f.status || 'open'}</Chip>
                    {f.label && <Chip tone="violet">{f.label}</Chip>}{f.similarity != null && <span className="small muted">sim {Number(f.similarity).toFixed(2)}</span>}
                    {f.score != null && <span className="small muted">score {Number(f.score).toFixed(2)}</span>}
                    <span className="small muted">{fmtDate(f.createdAt || f.created_at)}</span>
                  </div>
                  {f.explanation && <p className="small">{f.explanation}</p>}
                  <div className="side-by-side">
                    {[a, b].map((c, i) => (
                      <blockquote key={i} className="clause-quote">
                        <div className="small muted">{pick(c, 'docTitle', 'doc_title')} <span className="mono">{pick(c, 'eid', 'num')}</span></div>
                        <p>{pick(c, 'text') || pick(f, i ? 'bText' : 'aText', i ? 'b_text' : 'a_text') || '—'}</p>
                      </blockquote>
                    ))}
                  </div>
                  {(f.status || 'open') === 'open' && (
                    <div className="row-end">
                      <button type="button" id={`dismiss-${f.id}`} className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => resolve(f.id, 'dismissed')}>Dismiss</button>
                      <button type="button" id={`confirm-${f.id}`} className="btn btn-danger btn-sm" disabled={!!busy} onClick={() => resolve(f.id, 'confirmed')}>Confirm conflict</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AsyncView>
    </section>
  );
}

export default ConflictsView;

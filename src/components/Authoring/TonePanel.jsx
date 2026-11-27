import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, Chip, Loading, fmtDate } from '../ui';

export const scoreTone = (score, threshold = 70) => (score >= threshold ? 'green' : score >= threshold - 15 ? 'amber' : 'red');

export function ToneScore({ score, threshold }) {
  return (
    <span className={`tone-score tone-${scoreTone(score, threshold)}`} title={`threshold ${threshold}`}>
      <span className="meter wide"><span style={{ width: `${Math.max(2, score)}%` }} /></span> <strong>{score}</strong><span className="muted small">/100</span>
    </span>
  );
}

/** Clause-level suggestions (shared by the tone panel and refresh reviews). */
export function ToneSuggestions({ items, limit = 12 }) {
  if (!items?.length) return <p className="small muted">No clauses flagged.</p>;
  return (
    <ul className="plain tone-suggestions">
      {items.slice(0, limit).map((c, i) => (
        <li key={`${c.eid}-${i}`}>
          <div className="row-between"><span className="mono small">{c.eid}</span>{c.score != null && <Chip tone={scoreTone(c.score)}>{c.score}</Chip>}</div>
          {c.issues?.length > 0 && <p className="small muted">{c.issues.join(' · ')}</p>}
          {c.suggestion && <p className="small tone-suggest">→ {c.suggestion}</p>}
        </li>
      ))}
    </ul>
  );
}

/** Side panel in the version workspace: latest tone assessment + run a check. */
export default function TonePanel({ version, isAdmin = true }) {
  const t = useApi('authoring.getTone', { versionId: version.id });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = async () => {
    setBusy(true); setErr('');
    try { await mutate('authoring.toneCheck', { versionId: version.id }); await t.reload(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const a = t.data;
  const r = a?.result;
  return (
    <div className="panel glass">
      <div className="row-between">
        <h2 className="panel-title">Tone &amp; style</h2>
        {version.origin === 'ai' && <Chip tone="violet" title="AI drafts get Tone & Style and Legal review stages">✨ AI draft</Chip>}
      </div>
      {err && <div className="banner banner-red small">{err}</div>}
      {t.loading ? <Loading /> : !a ? <p className="small muted">Not checked yet.</p> : (
        <>
          <ToneScore score={a.score} threshold={r?.threshold ?? 70} />
          <p className="small muted">
            Profile v{a.profileVersion} {a.profileName}{a.profileActive === false && <Chip tone="amber">not active</Chip>} · {fmtDate(a.createdAt)} · {a.trigger}
            {a.stale && <> · <Chip tone="amber" title="Content changed since this check">stale</Chip></>}
          </p>
          {r && (
            <div className="tag-row">
              <Chip tone={r.readability.score >= 70 ? 'green' : 'amber'} title={`target grade ${r.readability.target}`}>Grade {r.readability.grade}</Chip>
              {r.jargon?.length > 0 && <Chip tone="amber" title={r.jargon.join(', ')}>{r.jargon.length} jargon term(s)</Chip>}
              {r.flagged?.length > 0 && <Chip tone="red">{r.flagged.length} clause(s) flagged</Chip>}
            </div>
          )}
          {r?.summary && <p className="small">{r.summary}</p>}
          {r?.flagged?.length > 0 && <details className="small"><summary>Suggestions</summary><ToneSuggestions items={r.flagged} /></details>}
        </>
      )}
      {isAdmin && <div className="row-end"><button type="button" id="tone-run" className="btn btn-secondary btn-sm" disabled={busy} onClick={run}>{busy ? 'Checking…' : a ? '↻ Re-check tone' : 'Check tone'}</button></div>}
    </div>
  );
}

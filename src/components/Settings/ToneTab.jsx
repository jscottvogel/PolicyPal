import { useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { useApi, Chip, Loading, ErrorBox, fmtDate } from '../ui';

const blankProfile = { name: '', dos: '', donts: '', readingLevel: 9, voice: 'we/you', strictness: '', samples: [] };

function ProfileEditor({ base, onDone, onCancel }) {
  const [f, setF] = useState(() => (base ? {
    name: base.name, dos: (base.dos || []).join('\n'), donts: (base.donts || []).join('\n'), readingLevel: base.readingLevel,
    voice: base.voice, strictness: base.strictness || '', samples: (base.samples || []).map((s) => ({ title: s.title || '', body: s.body, clauseId: s.clauseId })),
  } : blankProfile));
  const [activate, setActivate] = useState(true);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const search = async () => { try { setHits(await callApi('authoring.searchClauses', { q })); } catch (e) { setErr(e.message); } };
  const save = async () => {
    setBusy(true); setErr('');
    try { await mutate('authoring.createProfile', { ...f, activate }); onDone(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const setSample = (i, k, v) => setF({ ...f, samples: f.samples.map((s, j) => (j === i ? { ...s, [k]: v } : s)) });
  return (
    <div className="panel glass">
      <h2 className="panel-title">{base ? `New version from v${base.version}` : 'New tone profile'}</h2>
      <p className="small muted">Profiles are versioned and immutable — saving creates a new version, so past assessments stay auditable.</p>
      {err && <div className="banner banner-red">{err}</div>}
      <div className="form-grid">
        <label className="field span-2"><span>Name</span><input id="tone-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label className="field"><span>Do (one per line)</span><textarea id="tone-dos" rows={5} value={f.dos} onChange={(e) => setF({ ...f, dos: e.target.value })} /></label>
        <label className="field"><span>Don't (one per line)</span><textarea id="tone-donts" rows={5} value={f.donts} onChange={(e) => setF({ ...f, donts: e.target.value })} /></label>
        <label className="field"><span>Target reading grade</span><input id="tone-grade" type="number" min={4} max={18} value={f.readingLevel} onChange={(e) => setF({ ...f, readingLevel: Number(e.target.value) })} /></label>
        <label className="field"><span>Voice</span><input id="tone-voice" value={f.voice} onChange={(e) => setF({ ...f, voice: e.target.value })} placeholder="we/you" /></label>
        <label className="field span-2"><span>Strictness / modality guidance</span><input id="tone-strict" value={f.strictness} onChange={(e) => setF({ ...f, strictness: e.target.value })} placeholder='Use "must" for requirements, "should" for recommendations' /></label>
      </div>
      <h3 className="small muted">Sample passages ({f.samples.length})</h3>
      {f.samples.map((s, i) => (
        <div key={i} className="panel inset">
          <div className="row-between"><input id={`tone-sample-title-${i}`} placeholder="Title" value={s.title} onChange={(e) => setSample(i, 'title', e.target.value)} />
            <button type="button" id={`tone-sample-del-${i}`} className="btn btn-ghost btn-sm danger" onClick={() => setF({ ...f, samples: f.samples.filter((_, j) => j !== i) })}>✕</button></div>
          <textarea id={`tone-sample-body-${i}`} rows={3} value={s.body} onChange={(e) => setSample(i, 'body', e.target.value)} style={{ width: '100%', marginTop: 6 }} />
        </div>
      ))}
      <div className="tag-row">
        <button type="button" id="tone-sample-add" className="btn btn-ghost btn-sm" onClick={() => setF({ ...f, samples: [...f.samples, { title: '', body: '' }] })}>＋ Paste a sample</button>
        <input id="tone-clause-q" className="search" placeholder="…or find a published clause" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} />
        <button type="button" id="tone-clause-search" className="btn btn-ghost btn-sm" onClick={search}>Search</button>
      </div>
      {hits.length > 0 && (
        <ul className="plain aid-pick-list">
          {hits.map((h) => (
            <li key={h.clauseId} className="row-between">
              <span className="small"><span className="mono">{h.documentTitle} · {h.eid}</span> {h.text.slice(0, 140)}…</span>
              <button type="button" id={`tone-use-${h.clauseId}`} className="btn btn-ghost btn-sm" onClick={() => setF({ ...f, samples: [...f.samples, { title: `${h.documentTitle} — ${h.heading || h.eid}`, body: h.text, clauseId: h.clauseId }] })}>Use</button>
            </li>
          ))}
        </ul>
      )}
      <label className="check"><input type="checkbox" id="tone-activate" checked={activate} onChange={(e) => setActivate(e.target.checked)} /> Activate now (published policies will be re-evaluated by the nightly sweep)</label>
      <div className="row-end">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
        <button type="button" id="tone-save" className="btn btn-primary" disabled={busy || !f.name.trim()} onClick={save}>{busy ? 'Saving…' : 'Save version'}</button>
      </div>
    </div>
  );
}

/** Settings → Tone & drafting: profiles, threshold, overdue window, sweep cap, AI-draft stages. */
export default function ToneTab({ data, reload }) {
  const profiles = useApi('authoring.listProfiles', {});
  const s = data.settings;
  const [threshold, setThreshold] = useState(Number(s.tone_threshold ?? 70));
  const [overdue, setOverdue] = useState(Number(s.review_overdue_days ?? 365));
  const [cap, setCap] = useState(Number(s.tone_sweep_cap ?? 20));
  const [aiStages, setAiStages] = useState(s.ai_draft_extra_stages !== false);
  const [aiReason, setAiReason] = useState('');
  const [editing, setEditing] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { const out = await fn(); setMsg({ tone: 'green', text: typeof ok === 'function' ? ok(out) : ok }); profiles.reload(); reload(); } catch (e) { setMsg({ tone: 'red', text: e.message }); } finally { setBusy(false); }
  };
  const disabling = s.ai_draft_extra_stages !== false && !aiStages;
  const saveSettings = () => run(async () => {
    await mutate('settings.set', { key: 'tone_threshold', value: threshold });
    await mutate('settings.set', { key: 'review_overdue_days', value: overdue });
    await mutate('settings.set', { key: 'tone_sweep_cap', value: cap });
    if (aiStages !== (s.ai_draft_extra_stages !== false)) await mutate('settings.set', { key: 'ai_draft_extra_stages', value: aiStages, reason: aiReason });
  }, 'Tone settings saved.');

  if (editing) return <ProfileEditor base={editing === 'new' ? null : editing} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); profiles.reload(); setMsg({ tone: 'green', text: 'Profile version saved.' }); }} />;

  const d = profiles.data;
  return (
    <div className="tone-settings">
      {msg && <div className={`banner banner-${msg.tone}`}>{msg.text}</div>}
      <div className="panel glass">
        <h2 className="panel-title">Tone governance</h2>
        <div className="form-grid">
          <label className="field"><span>Tone threshold (score below opens a refresh review)</span><input id="tone-threshold" type="number" min={0} max={100} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} /></label>
          <label className="field"><span>Overdue for review after (days)</span><input id="tone-overdue" type="number" min={30} max={1825} value={overdue} onChange={(e) => setOverdue(Number(e.target.value))} /></label>
          <label className="field"><span>Nightly re-evaluation cap (policies / night)</span><input id="tone-cap" type="number" min={0} max={200} value={cap} onChange={(e) => setCap(Number(e.target.value))} /></label>
        </div>
        <label className="check"><input type="checkbox" id="tone-ai-stages" checked={aiStages} onChange={(e) => setAiStages(e.target.checked)} /> AI drafts always get Tone &amp; Style and Legal review stages</label>
        {disabling && <label className="field"><span>Reason for disabling (required, logged)</span><input id="tone-ai-reason" value={aiReason} onChange={(e) => setAiReason(e.target.value)} /></label>}
        <div className="row-end">
          <button type="button" id="tone-sweep-now" className="btn btn-ghost" disabled={busy} onClick={() => run(() => mutate('authoring.runSweep', { cap: 3 }), (o) => `Sweep: ${o.checked ?? 0} checked, ${o.refreshes ?? 0} refresh review(s) opened${o.skipped ? ` (${o.skipped})` : ''}.`)}>Run sweep now (3)</button>
          <button type="button" id="tone-settings-save" className="btn btn-primary" disabled={busy || (disabling && !aiReason.trim())} onClick={saveSettings}>Save</button>
        </div>
      </div>

      <div className="panel glass">
        <div className="row-between">
          <h2 className="panel-title">Tone profiles</h2>
          <button type="button" id="tone-new" className="btn btn-secondary btn-sm" onClick={() => setEditing('new')}>＋ New profile</button>
        </div>
        {profiles.loading ? <Loading /> : profiles.error ? <ErrorBox error={profiles.error} onRetry={profiles.reload} /> : d && (
          <>
            {d.pendingReevaluation > 0 && <p className="small"><Chip tone="amber">{d.pendingReevaluation}</Chip> published polic{d.pendingReevaluation === 1 ? 'y has' : 'ies have'} not been checked against the active profile yet.</p>}
            <ul className="plain tone-profiles">
              {d.profiles.map((p) => (
                <li key={p.id} className={p.active ? 'active' : ''}>
                  <div className="row-between">
                    <div><strong>v{p.version} · {p.name}</strong> {p.active && <Chip tone="green">active</Chip>}
                      <div className="small muted">Grade ≤ {p.readingLevel} · voice {p.voice} · {p.samples.length} sample(s) · {p.assessments} assessment(s) · {fmtDate(p.createdAt)}</div></div>
                    <div className="tag-row" style={{ margin: 0 }}>
                      <button type="button" id={`tone-edit-${p.version}`} className="btn btn-ghost btn-sm" onClick={() => setEditing(p)}>New version</button>
                      {!p.active && <button type="button" id={`tone-activate-${p.version}`} className="btn btn-secondary btn-sm" disabled={busy} onClick={() => run(() => mutate('authoring.activateProfile', { id: p.id }), (o) => `Activated. ${o.queuedForReevaluation} published polic${o.queuedForReevaluation === 1 ? 'y' : 'ies'} queued for re-evaluation.`)}>Activate</button>}
                      {!p.active && !p.assessments && <button type="button" id={`tone-del-${p.version}`} className="btn btn-ghost btn-sm danger" disabled={busy} onClick={() => confirm(`Delete profile v${p.version}?`) && run(() => mutate('authoring.deleteProfile', { id: p.id }), 'Deleted.')}>Delete</button>}
                    </div>
                  </div>
                  <details className="small"><summary>Details</summary>
                    <div className="form-grid">
                      <div><strong className="small">Do</strong><ul>{p.dos.map((x) => <li key={x}>{x}</li>)}</ul></div>
                      <div><strong className="small">Don't</strong><ul>{p.donts.map((x) => <li key={x}>{x}</li>)}</ul></div>
                    </div>
                    {p.samples.map((sm) => <blockquote key={sm.id} className="tone-sample"><strong>{sm.title}</strong><br />{sm.body}</blockquote>)}
                  </details>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

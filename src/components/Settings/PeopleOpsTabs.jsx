/** R3b admin tabs: policy translations review, manager-guide clause tagging + reporting lines, and LLM usage / rate limits. */
import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, AsyncView, Chip, Loading, fmtDate } from '../ui';

const LANG_LABEL = { es: 'Español' };

function Msg({ msg }) {
  if (!msg) return null;
  return <div className={`banner ${msg.ok ? 'banner-indigo' : 'banner-amber'}`} role="status">{msg.text}</div>;
}

function DocPicker({ id, value, onChange, publishedOnly }) {
  const docs = useApi('library.listDocuments', {});
  const list = (docs.data || []).filter((d) => d.currentVersion && (!publishedOnly || d.currentVersion.status === 'published'));
  return (
    <label className="field" htmlFor={id}><span>Policy</span>
      <select id={id} value={value?.id || ''} onChange={(e) => onChange(list.find((d) => d.id === e.target.value) || null)}>
        <option value="">{docs.loading ? 'Loading…' : 'Choose a policy'}</option>
        {list.map((d) => <option key={d.id} value={d.id}>{d.title} ({d.currentVersion.versionLabel})</option>)}
      </select>
    </label>
  );
}

/** HR admin: generate an AI draft translation, edit it, approve it. Employees only ever see approved translations. */
export function TranslationsTab() {
  const [doc, setDoc] = useState(null);
  const [lang] = useState('es');
  const versionId = doc?.currentVersion?.id;
  const s = useApi('translations.get', { versionId }, { skip: !versionId });
  const [text, setText] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const tr = s.data?.translations?.find((x) => x.lang === lang) || null;
  const body = text ?? tr?.markdown ?? '';
  const run = async (action, payload, ok) => {
    setBusy(true); setMsg(null);
    try { await mutate(action, { versionId, lang, ...payload }); setMsg({ ok: true, text: ok }); setText(null); s.reload(); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };
  return (
    <div className="glass panel" id="translations-tab">
      <h3>Policy translations</h3>
      <p className="section-help">AI drafts must be reviewed and approved by HR before employees see them. The English version always controls; employees see a banner saying so.</p>
      <div className="form-grid">
        <DocPicker id="tr-doc" value={doc} onChange={(d) => { setDoc(d); setText(null); setMsg(null); }} publishedOnly />
        <label className="field" htmlFor="tr-lang"><span>Language</span>
          <select id="tr-lang" value={lang} disabled><option value="es">{LANG_LABEL.es}</option></select></label>
      </div>
      <Msg msg={msg} />
      {versionId && (s.loading ? <Loading /> : s.error ? <div className="banner banner-amber">{s.error.message}</div> : (
        <>
          <div className="toolbar translation-bar">
            {tr ? <Chip tone={tr.status === 'approved' ? 'green' : 'amber'}>{tr.status}</Chip> : <Chip>none</Chip>}
            {tr?.stale && <Chip tone="red">English changed — re-translate</Chip>}
            {tr && <span className="muted">{tr.translatedBy === 'ai' ? `AI (${tr.modelId || 'model'})` : 'Human'} · updated {fmtDate(tr.updatedAt)}{tr.reviewedBy ? ` · approved by ${tr.reviewedBy}` : ''}</span>}
            <span className="spacer" />
            <button type="button" id="tr-generate" className="btn" disabled={busy} onClick={() => run('translations.generate', {}, 'AI draft generated — please review.')}>{busy ? 'Working…' : tr ? 'Regenerate AI draft' : 'Generate AI draft'}</button>
            <button type="button" id="tr-save" className="btn" disabled={busy || !body.trim() || text === null} onClick={() => run('translations.save', { markdown: body }, 'Saved as draft (human edit).')}>Save edits</button>
            <button type="button" id="tr-approve" className="btn btn-primary" disabled={busy || !tr || tr.status === 'approved' || text !== null || tr.stale} onClick={() => run('translations.approve', {}, 'Approved — visible to Spanish-speaking employees.')}>Approve</button>
          </div>
          <div className="team-grid">
            <div><h4>English (controls)</h4><pre className="guide-doc">{s.data.english}</pre></div>
            <div><h4>{LANG_LABEL[lang]}</h4>
              <textarea id="tr-text" className="guide-doc" rows={24} value={body} placeholder="Generate an AI draft or paste a human translation" onChange={(e) => setText(e.target.value)} /></div>
          </div>
        </>
      ))}
    </div>
  );
}

/** HR admin: tag clauses as manager guidance and set reporting lines (managerId on profiles). */
export function ManagerGuideTab() {
  const [doc, setDoc] = useState(null);
  const clauses = useApi('library.clausesAsOf', { documentId: doc?.id }, { skip: !doc });
  const tags = useApi('team.clauseAudiences', { documentId: doc?.id }, { skip: !doc });
  const [msg, setMsg] = useState(null);
  const [line, setLine] = useState({ userId: '', managerId: '' });
  const tagged = new Set((tags.data || []).filter((x) => x.audience === 'manager').map((x) => x.clauseId));
  const toggle = async (clauseId, on) => {
    setMsg(null);
    try { await mutate('team.setClauseAudience', { clauseId, audience: 'manager', on }); tags.reload(); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
  };
  const saveLine = async (e) => {
    e.preventDefault(); setMsg(null);
    try {
      await mutate('profile.adminUpdate', { userId: line.userId.trim(), managerId: line.managerId.trim() || null });
      setMsg({ ok: true, text: 'Reporting line saved.' }); setLine({ userId: '', managerId: '' });
    } catch (e2) { setMsg({ ok: false, text: e2.message }); }
  };
  return (
    <div className="glass panel" id="manager-guide-tab">
      <h3>Reporting lines</h3>
      <p className="section-help">Managers see only their direct reports. Give the manager the profile role "Manager" (or sync it from your HR system).</p>
      <form className="form-grid" onSubmit={saveLine}>
        <label className="field" htmlFor="ml-user"><span>Employee user id</span><input id="ml-user" value={line.userId} onChange={(e) => setLine({ ...line, userId: e.target.value })} /></label>
        <label className="field" htmlFor="ml-manager"><span>Manager user id (blank clears)</span><input id="ml-manager" value={line.managerId} onChange={(e) => setLine({ ...line, managerId: e.target.value })} /></label>
        <div className="row-end"><button type="submit" id="ml-save" className="btn btn-primary" disabled={!line.userId.trim()}>Save</button></div>
      </form>
      <h3>Manager guide clauses</h3>
      <p className="section-help">Tagged clauses appear in the Manager guide panel on the Team page.</p>
      <DocPicker id="mg-doc" value={doc} onChange={setDoc} publishedOnly />
      <Msg msg={msg} />
      {doc && (
        <AsyncView state={clauses} emptyTitle="No in-force clauses">
          {(list) => (
            <ul className="guide-clause-list">
              {list.filter((c) => c.nodeType !== 'list' && (c.text || c.heading)).map((c) => (
                <li key={c.clauseId} className="guide-clause">
                  <label><input type="checkbox" id={`mg-${c.clauseId}`} checked={tagged.has(c.clauseId)} onChange={(e) => toggle(c.clauseId, e.target.checked)} />
                    {' '}<strong>{c.num} {c.heading}</strong> <span className="muted">{(c.text || '').slice(0, 160)}</span></label>
                </li>
              ))}
            </ul>
          )}
        </AsyncView>
      )}
    </div>
  );
}

const fmtN = (n) => Number(n || 0).toLocaleString();

/** Admin: Bedrock token usage / estimated cost and per-user chat rate limits. */
export function UsageTab() {
  const [days, setDays] = useState(30);
  const s = useApi('usage.summary', { days });
  const [f, setF] = useState(null);
  const [msg, setMsg] = useState(null);
  const limits = f ?? s.data?.limits;
  const save = async (e) => {
    e.preventDefault(); setMsg(null);
    try { await mutate('usage.setLimits', { windowMinutes: Number(limits.windowMinutes), windowMax: Number(limits.windowMax), dailyMax: Number(limits.dailyMax) }); setMsg({ ok: true, text: 'Limits saved.' }); setF(null); s.reload(); }
    catch (e2) { setMsg({ ok: false, text: e2.message }); }
  };
  return (
    <div className="glass panel" id="usage-tab">
      <div className="toolbar"><h3>LLM usage &amp; cost</h3><span className="spacer" />
        <select id="usage-days" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">
          {[7, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}
        </select></div>
      <AsyncView state={s} emptyTitle="No usage yet">
        {(d) => (
          <>
            <div className="team-grid">
              <div className="stat"><span className="muted">Calls</span><strong id="usage-calls">{fmtN(d.total.calls)}</strong></div>
              <div className="stat"><span className="muted">Input / output tokens</span><strong>{fmtN(d.total.inputTokens)} / {fmtN(d.total.outputTokens)}</strong></div>
              <div className="stat"><span className="muted">Estimated cost (USD)</span><strong id="usage-cost">${d.total.costUsd.toFixed(2)}</strong></div>
            </div>
            <h4>By action</h4>
            <table className="table"><thead><tr><th>Function</th><th>Action</th><th>Calls</th><th>Tokens in/out</th><th>Est. $</th></tr></thead>
              <tbody>{d.byAction.map((a) => <tr key={`${a.fn}:${a.action}`}><td>{a.fn}</td><td>{a.action || '—'}</td><td>{fmtN(a.calls)}</td><td>{fmtN(a.inputTokens)} / {fmtN(a.outputTokens)}</td><td>{a.costUsd.toFixed(4)}</td></tr>)}</tbody></table>
            {d.topUsers?.length > 0 && (<>
              <h4>Top chat users (pseudonymised)</h4>
              <table className="table"><tbody>{d.topUsers.map((u) => <tr key={u.user}><td>{u.user}</td><td>{fmtN(u.calls)} calls</td><td>{fmtN(u.inputTokens + u.outputTokens)} tokens</td></tr>)}</tbody></table>
            </>)}
            <p className="section-help">Costs are estimates from logged token counts and list prices; your AWS bill is authoritative.</p>
          </>
        )}
      </AsyncView>
      {limits && (
        <form onSubmit={save}>
          <h3>Chat rate limits (per user)</h3>
          <div className="form-grid">
            <label className="field" htmlFor="rl-window"><span>Window (minutes)</span><input id="rl-window" type="number" min="1" value={limits.windowMinutes} onChange={(e) => setF({ ...limits, windowMinutes: e.target.value })} /></label>
            <label className="field" htmlFor="rl-max"><span>Max questions per window</span><input id="rl-max" type="number" min="1" value={limits.windowMax} onChange={(e) => setF({ ...limits, windowMax: e.target.value })} /></label>
            <label className="field" htmlFor="rl-daily"><span>Max questions per day</span><input id="rl-daily" type="number" min="1" value={limits.dailyMax} onChange={(e) => setF({ ...limits, dailyMax: e.target.value })} /></label>
          </div>
          <Msg msg={msg} />
          <div className="row-end"><button type="submit" id="rl-save" className="btn btn-primary" disabled={!f}>Save limits</button></div>
        </form>
      )}
    </div>
  );
}

import { lazy, Suspense, useEffect, useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, Loading } from '../ui';
import { ChainEditor } from './ChainEditor';
import { TIER_TONE } from '../Reviews/ReviewParts';

const RulesView = lazy(() => import('../Rules/RulesView'));
const EscalationsView = lazy(() => import('../Escalations/EscalationsView'));
const ToneTab = lazy(() => import('./ToneTab'));
const TranslationsTab = lazy(() => import('./PeopleOpsTabs').then((m) => ({ default: m.TranslationsTab })));
const ManagerGuideTab = lazy(() => import('./PeopleOpsTabs').then((m) => ({ default: m.ManagerGuideTab })));
const UsageTab = lazy(() => import('./PeopleOpsTabs').then((m) => ({ default: m.UsageTab })));
const HrSettingsTab = lazy(() => import('../HR/HrPages').then((m) => ({ default: m.HrSettingsTab })));

const ReviewSchedule = lazy(() => import('../Governance/PolicyGovernance').then((m) => ({ default: m.ReviewSchedule })));

const TABS = [['areas', 'Compliance areas'], ['reviewers', 'Reviewers'], ['chains', 'Approval chains'], ['routing', 'Routing'], ['review-schedule', 'Review schedule'], ['tone', 'Tone & drafting'], ['hr', 'HR'], ['translations', 'Translations'], ['manager-guide', 'Managers'], ['usage', 'Usage'], ['rules', 'Decision rules'], ['escalations', 'Escalations']];
const TIER_HELP = { low: 'No compliance areas touched', standard: 'One or more areas', high: 'Any high-risk area (e.g. Privacy, PCI, HIPAA)', critical: 'Many areas at once (see threshold)' };

function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { await fn(); if (ok) setMsg({ tone: 'green', text: ok }); return true; } catch (e) { setMsg({ tone: 'red', text: e.message }); return false; } finally { setBusy(false); }
  };
  return { busy, msg, run };
}
const Msg = ({ msg }) => (msg ? <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div> : null);

function AreasTab({ data, reload }) {
  const blank = { key: '', name: '', scfDomains: '', frameworks: '', highRisk: false, enabled: true, sort: 0, isNew: true };
  const [edit, setEdit] = useState(null);
  const { busy, msg, run } = useAction();
  const save = async () => { if (await run(() => mutate('settings.upsertArea', edit), 'Area saved.')) { setEdit(null); reload(); } };
  return (
    <div className="panel glass">
      <div className="editor-head"><h2 className="panel-title">Compliance areas</h2><button type="button" id="area-new" className="btn btn-secondary btn-sm" onClick={() => setEdit(blank)}>＋ Add area</button></div>
      <p className="small muted">Areas are suggested automatically from the SCF domains and frameworks of a policy's mapped controls. High-risk areas raise sensitivity to High.</p>
      <Msg msg={msg} />
      {edit && (
        <div className="panel inset form-grid">
          <label className="field"><span>Key</span><input id="area-key" value={edit.key} disabled={!edit.isNew} onChange={(e) => setEdit({ ...edit, key: e.target.value })} placeholder="privacy" /></label>
          <label className="field"><span>Name</span><input id="area-name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
          <label className="field"><span>SCF domains (comma separated)</span><input id="area-domains" value={edit.scfDomains} onChange={(e) => setEdit({ ...edit, scfDomains: e.target.value })} placeholder="PRI, DCH" /></label>
          <label className="field"><span>Framework keys (comma separated)</span><input id="area-fws" value={edit.frameworks} onChange={(e) => setEdit({ ...edit, frameworks: e.target.value })} placeholder="gdpr, hipaa" /></label>
          <label className="check"><input type="checkbox" id="area-risk" checked={edit.highRisk} onChange={(e) => setEdit({ ...edit, highRisk: e.target.checked })} /> High-risk area</label>
          <label className="check"><input type="checkbox" id="area-enabled" checked={edit.enabled} onChange={(e) => setEdit({ ...edit, enabled: e.target.checked })} /> Enabled</label>
          <div className="row-end span-2"><button type="button" className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button><button type="button" id="area-save" className="btn btn-primary" disabled={busy} onClick={save}>Save area</button></div>
        </div>
      )}
      <table className="table">
        <thead><tr><th>Area</th><th>SCF domains</th><th>Frameworks</th><th>Risk</th><th /></tr></thead>
        <tbody>
          {data.areas.map((a) => (
            <tr key={a.key} className={a.enabled ? '' : 'muted'}>
              <td><strong>{a.name}</strong> <span className="mono muted">{a.key}</span>{!a.enabled && <> <Chip>disabled</Chip></>}</td>
              <td className="mono small">{a.scfDomains.join(', ') || '—'}</td>
              <td className="mono small">{a.frameworks.join(', ') || '—'}</td>
              <td>{a.highRisk ? <Chip tone="amber">high</Chip> : <Chip tone="slate">normal</Chip>}</td>
              <td className="nowrap">
                <button type="button" id={`area-edit-${a.key}`} className="btn btn-ghost btn-sm" onClick={() => setEdit({ ...a, scfDomains: a.scfDomains.join(', '), frameworks: a.frameworks.join(', ') })}>Edit</button>{' '}
                <button type="button" id={`area-del-${a.key}`} className="btn btn-ghost btn-sm danger" onClick={() => confirm(`Delete area ${a.name}?`) && run(() => mutate('settings.deleteArea', { key: a.key })).then(reload)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReviewersTab({ data, reload }) {
  const roles = [...new Set(['legal', 'ciso', 'executive', ...data.chains.flatMap((c) => c.stages.flatMap((s) => s.roles || [])), ...data.reviewers.filter((r) => r.scope === 'role').map((r) => r.areaKey)])];
  const [form, setForm] = useState({ target: data.areas[0] ? `area:${data.areas[0].key}` : 'role:legal', who: '' });
  const { busy, msg, run } = useAction();
  const add = async () => {
    const [scope, areaKey] = form.target.split(':');
    const who = form.who.trim();
    const ok = await run(() => mutate('settings.addReviewer', { scope, areaKey, ...(who.includes('@') ? { email: who } : { userId: who }) }), 'Reviewer added.');
    if (ok) { setForm({ ...form, who: '' }); reload(); }
  };
  const groups = [...data.areas.map((a) => ({ k: `area:${a.key}`, label: a.name, kind: 'Area' })), ...roles.map((r) => ({ k: `role:${r}`, label: r, kind: 'Role' }))];
  return (
    <div className="panel glass">
      <h2 className="panel-title">Reviewers</h2>
      <p className="small muted">Assign people (by email or user id) to areas and named roles. Unassigned slots can be decided by any admin. Authors never review their own submissions.</p>
      <Msg msg={msg} />
      <div className="toolbar wrap">
        <select id="rev-target" value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} aria-label="Area or role">
          <optgroup label="Areas">{data.areas.map((a) => <option key={a.key} value={`area:${a.key}`}>{a.name}</option>)}</optgroup>
          <optgroup label="Roles">{roles.map((r) => <option key={r} value={`role:${r}`}>{r}</option>)}</optgroup>
        </select>
        <input id="rev-who" list="rev-people" className="search" placeholder="email or user id" value={form.who} onChange={(e) => setForm({ ...form, who: e.target.value })} />
        <datalist id="rev-people">{data.people.map((p) => <option key={p.userId} value={p.email || p.userId}>{p.department || ''}</option>)}</datalist>
        <input id="rev-newrole" className="search narrow" placeholder="…or new role key" onKeyDown={(e) => { if (e.key === 'Enter' && e.currentTarget.value.trim()) { setForm({ ...form, target: `role:${e.currentTarget.value.trim().toLowerCase()}` }); e.currentTarget.value = ''; } }} />
        <button type="button" id="rev-add" className="btn btn-primary" disabled={busy || !form.who.trim()} onClick={add}>＋ Assign</button>
        {form.target.startsWith('role:') && !roles.includes(form.target.slice(5)) && <Chip tone="violet">new role: {form.target.slice(5)}</Chip>}
      </div>
      <div className="reviewer-grid">
        {groups.map((g) => {
          const list = data.reviewers.filter((r) => `${r.scope}:${r.areaKey}` === g.k);
          return (
            <div key={g.k} className="reviewer-card">
              <div className="tl-head"><strong>{g.label}</strong><Chip tone={g.kind === 'Area' ? 'violet' : 'teal'}>{g.kind}</Chip></div>
              {list.length ? (
                <ul className="plain">
                  {list.map((r) => (
                    <li key={r.id} className="reviewer-pill"><span>{r.email || r.userId}</span>
                      <button type="button" id={`rev-del-${r.id}`} className="link" aria-label="Remove" onClick={() => run(() => mutate('settings.removeReviewer', { id: r.id })).then(reload)}>✕</button></li>
                  ))}
                </ul>
              ) : <p className="small muted">Any admin</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ChainsTab({ data, reload }) {
  const [drafts, setDrafts] = useState(() => Object.fromEntries(data.chains.map((c) => [c.tier, c.stages])));
  useEffect(() => { setDrafts(Object.fromEntries(data.chains.map((c) => [c.tier, c.stages]))); }, [data.chains]);
  const { busy, msg, run } = useAction();
  return (
    <>
      <Msg msg={msg} />
      <div className="grid-2">
        {data.tiers.map((t) => (
          <div key={t} className="panel glass">
            <div className="editor-head">
              <h2 className="panel-title"><Chip tone={TIER_TONE[t]}>{t}</Chip> chain</h2>
              <button type="button" id={`chain-save-${t}`} className="btn btn-primary btn-sm" disabled={busy}
                onClick={() => run(() => mutate('settings.upsertChain', { tier: t, stages: drafts[t] || [] }), `${t} chain saved.`).then(reload)}>Save</button>
            </div>
            <p className="small muted">{TIER_HELP[t]}</p>
            <ChainEditor value={drafts[t] || []} onChange={(v) => setDrafts({ ...drafts, [t]: v })} idPrefix={`chain-${t}`} />
          </div>
        ))}
      </div>
    </>
  );
}

function RoutingTab({ data, reload }) {
  const [threshold, setThreshold] = useState(Number(data.settings.critical_area_threshold ?? 4));
  const [auto, setAuto] = useState(data.settings.auto_publish !== false);
  const [selfOk, setSelfOk] = useState(data.settings.allow_self_approval === true);
  const [selfReason, setSelfReason] = useState('');
  const selfChanged = selfOk !== (data.settings.allow_self_approval === true);
  const { busy, msg, run } = useAction();
  const save = () => run(async () => {
    await mutate('settings.set', { key: 'critical_area_threshold', value: threshold });
    await mutate('settings.set', { key: 'auto_publish', value: auto });
    if (selfChanged) await mutate('settings.set', { key: 'allow_self_approval', value: selfOk, reason: selfReason });
  }, 'Routing settings saved.').then(reload);
  return (
    <div className="panel glass narrow-page">
      <h2 className="panel-title">Sensitivity & publishing</h2>
      <Msg msg={msg} />
      <p className="small muted">Sensitivity is derived by the system from the areas a policy touches. Admins can raise it per policy (with a reason) from the Policies workspace; lowering it needs a second admin.</p>
      <label className="field"><span>Areas touched for Critical</span><input id="routing-threshold" type="number" min={2} max={10} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} /></label>
      <label className="check"><input id="routing-autopublish" type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Auto-publish when the final stage approves (on the requested effective date)</label>
      <h2 className="panel-title" style={{ marginTop: 16 }}>Separation of duties</h2>
      <p className="small muted">By default the author or submitter of a version can never approve it or decide its review tasks, and overrides need a second admin.</p>
      <label className="check"><input id="routing-self-approval" type="checkbox" checked={selfOk} onChange={(e) => setSelfOk(e.target.checked)} /> Allow self-approval (not recommended — flagged on the scorecard)</label>
      {selfOk && <div className="banner banner-amber">⚠ Self-approval weakens separation of duties. Every self-approval is tagged in the audit trail.</div>}
      {selfChanged && selfOk && <label className="field"><span>Reason (required, audited)</span><input id="routing-self-reason" value={selfReason} onChange={(e) => setSelfReason(e.target.value)} /></label>}
      <div className="row-end"><button type="button" id="routing-save" className="btn btn-primary" disabled={busy || (selfChanged && selfOk && !selfReason.trim())} onClick={save}>Save</button></div>
    </div>
  );
}

export default function SettingsPage() {
  const [tab, setTab] = useState('areas');
  const s = useApi('settings.get', {});
  return (
    <section className="fade-in">
      <PageHeader title="Settings" subtitle="Review routing, reviewers, approval chains and automation" />
      <div className="toolbar"><div className="segmented" role="tablist">
        {TABS.map(([k, l]) => <button key={k} type="button" role="tab" id={`settings-tab-${k}`} aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div></div>
      {tab === 'rules' ? <Suspense fallback={<Loading />}><RulesView /></Suspense>
        : tab === 'hr' ? <Suspense fallback={<Loading />}><HrSettingsTab /></Suspense>
        : tab === 'translations' ? <Suspense fallback={<Loading />}><TranslationsTab /></Suspense>
        : tab === 'manager-guide' ? <Suspense fallback={<Loading />}><ManagerGuideTab /></Suspense>
        : tab === 'usage' ? <Suspense fallback={<Loading />}><UsageTab /></Suspense>
        : tab === 'escalations' ? <Suspense fallback={<Loading />}><EscalationsView /></Suspense>
        : tab === 'review-schedule' ? <Suspense fallback={<Loading />}><ReviewSchedule /></Suspense>
          : (
            <AsyncView state={s} emptyTitle="Settings unavailable">
              {(data) => (tab === 'areas' ? <AreasTab data={data} reload={s.reload} />
                : tab === 'reviewers' ? <ReviewersTab data={data} reload={s.reload} />
                  : tab === 'chains' ? <ChainsTab data={data} reload={s.reload} />
                    : tab === 'tone' ? <Suspense fallback={<Loading />}><ToneTab data={data} reload={s.reload} /></Suspense>
                    : <RoutingTab data={data} reload={s.reload} />)}
            </AsyncView>
          )}
    </section>
  );
}

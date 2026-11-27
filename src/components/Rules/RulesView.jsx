import { useState } from 'react';
import { mutate, callApi } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip } from '../ui';

const blank = { id: undefined, name: '', description: '', enabled: true, condition: '{\n  "==": [{ "var": "jurisdiction" }, "US-CA"]\n}', outcome: '{\n  "decision": "require_approval",\n  "message": "California employees need HR approval"\n}', clauseId: '' };
const toText = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? {}, null, 2));
const parseOrErr = (s, label) => { try { return JSON.parse(s); } catch (e) { throw new Error(`${label} is not valid JSON: ${e.message}`); } };

export function RulesView() {
  const rules = useApi('rules.list', {});
  const [edit, setEdit] = useState(null);
  const [msg, setMsg] = useState(null);
  const [facts, setFacts] = useState('{\n  "role": "employee",\n  "jurisdiction": "US-CA",\n  "tenureMonths": 8\n}');
  const [fired, setFired] = useState(null);
  const [busy, setBusy] = useState('');

  const open = (r) => setEdit(r ? { ...blank, ...r, condition: toText(r.condition), outcome: toText(r.outcome), clauseId: r.clauseId || '' } : { ...blank });

  const save = async (e) => {
    e.preventDefault();
    setBusy('save');
    setMsg(null);
    try {
      await mutate('rules.upsert', { ...edit, clauseId: edit.clauseId || undefined, condition: parseOrErr(edit.condition, 'Condition'), outcome: parseOrErr(edit.outcome, 'Outcome') });
      setEdit(null);
      setMsg({ tone: 'green', text: 'Rule saved.' });
      rules.reload();
    } catch (e2) {
      setMsg({ tone: 'red', text: e2.message });
    } finally {
      setBusy('');
    }
  };
  const del = async (r) => {
    if (!window.confirm(`Delete rule "${r.name}"?`)) return;
    try { await mutate('rules.delete', { id: r.id }); rules.reload(); } catch (e) { setMsg({ tone: 'red', text: e.message }); }
  };
  const evaluate = async () => {
    setBusy('eval');
    setFired(null);
    try {
      setFired(await callApi('rules.evaluate', { facts: parseOrErr(facts, 'Facts') }));
    } catch (e) {
      setFired({ error: e.message });
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="fade-in">
      <PageHeader title="Rules" subtitle="Deterministic JSON-Logic checks that complement AI answers">
        <button type="button" id="rule-new" className="btn btn-primary" onClick={() => open(null)}>＋ New rule</button>
      </PageHeader>
      {msg && <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div>}
      <div className="grid-2">
        <div>
          {edit && (
            <form className="panel glass form-grid" onSubmit={save}>
              <h2 className="panel-title span-2">{edit.id ? 'Edit rule' : 'New rule'}</h2>
              <label className="field"><span>Name</span><input id="rule-name" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
              <label className="field"><span>Linked clause ID</span><input id="rule-clause" value={edit.clauseId} onChange={(e) => setEdit({ ...edit, clauseId: e.target.value })} /></label>
              <label className="field span-2"><span>Description</span><input id="rule-desc" value={edit.description || ''} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
              <label className="field"><span>Condition (JSON-Logic)</span><textarea id="rule-condition" rows={8} className="mono" value={edit.condition} onChange={(e) => setEdit({ ...edit, condition: e.target.value })} /></label>
              <label className="field"><span>Outcome</span><textarea id="rule-outcome" rows={8} className="mono" value={edit.outcome} onChange={(e) => setEdit({ ...edit, outcome: e.target.value })} /></label>
              <label className="check span-2"><input id="rule-enabled" type="checkbox" checked={edit.enabled !== false} onChange={(e) => setEdit({ ...edit, enabled: e.target.checked })} /> Enabled</label>
              <div className="span-2 row-end">
                <button type="button" id="rule-cancel" className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button>
                <button type="submit" id="rule-save" className="btn btn-primary" disabled={busy === 'save'}>Save rule</button>
              </div>
            </form>
          )}
          <AsyncView state={rules} emptyTitle="No rules yet" emptyIcon="⚖">
            {(rows) => (
              <ul className="rule-list">
                {rows.map((r) => (
                  <li key={r.id} className="panel glass rule">
                    <div className="rule-head">
                      <strong>{r.name}</strong>
                      <Chip tone={r.enabled === false ? 'slate' : 'green'}>{r.enabled === false ? 'disabled' : 'enabled'}</Chip>
                      <span className="spacer" />
                      <button type="button" id={`rule-edit-${r.id}`} className="btn btn-ghost btn-sm" onClick={() => open(r)}>Edit</button>
                      <button type="button" id={`rule-del-${r.id}`} className="btn btn-ghost btn-sm danger" onClick={() => del(r)}>Delete</button>
                    </div>
                    {r.description && <p className="small muted">{r.description}</p>}
                    <pre className="code small">{toText(r.condition)}</pre>
                  </li>
                ))}
              </ul>
            )}
          </AsyncView>
        </div>
        <div className="panel glass">
          <h2 className="panel-title">Evaluate sandbox</h2>
          <label className="field"><span>Facts (JSON)</span><textarea id="rule-facts" rows={10} className="mono" value={facts} onChange={(e) => setFacts(e.target.value)} /></label>
          <button type="button" id="rule-evaluate" className="btn btn-primary full" onClick={evaluate} disabled={busy === 'eval'}>{busy === 'eval' ? 'Evaluating…' : '▶ Evaluate'}</button>
          {fired?.error && <div className="banner banner-red">{fired.error}</div>}
          {Array.isArray(fired) && (fired.length === 0 ? <p className="muted">No rules fired.</p> : (
            <ul className="plain fired">
              {fired.map((f, i) => (
                <li key={i} className="fired-item">
                  <div><strong>{f.rule?.name || f.rule || 'rule'}</strong>{f.eid && <span className="mono small muted"> {f.eid}</span>} <Chip tone="amber">{f.decision}</Chip></div>
                  {f.message && <p className="small">{f.message}</p>}
                  {f.clauseId && <span className="mono small muted">clause {String(f.clauseId).slice(0, 8)}</span>}
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>
    </section>
  );
}

export default RulesView;

import { useMemo, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { useApi, Chip, Modal, Loading } from '../ui';

const TAG_RE = /\[\[\s*((?:C\d+\s*,?\s*)+)\]\]/gi;
const COPYRIGHTED = /^(iso|pci|soc)/i;
const tagsOf = (s) => [...s.matchAll(TAG_RE)].flatMap((m) => m[1].split(',').map((x) => x.trim().toUpperCase()).filter(Boolean));
const splitBlocks = (md) => md.replace(/\r\n/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

function ControlPicker({ selected, setSelected }) {
  const fws = useApi('governance.listFrameworks', {});
  const [fw, setFw] = useState('scf');
  const [q, setQ] = useState('');
  const [mode, setMode] = useState('search');
  const list = useApi('governance.listControls', { frameworkKey: fw, search: q, limit: 30 }, { skip: mode !== 'search' || q.trim().length < 2 });
  const fams = useApi('authoring.controlFamilies', { frameworkKey: fw }, { skip: mode !== 'family' });
  const gaps = useApi('authoring.gaps', { limit: 30 }, { skip: mode !== 'gaps' });
  const has = (id) => selected.some((c) => c.id === id);
  const toggle = (c) => setSelected(has(c.id) ? selected.filter((x) => x.id !== c.id) : [...selected, { id: c.id, ref: c.ref, title: c.title, framework: c.framework || fw }]);
  const addFamily = async (family) => {
    const rows = await callApi('authoring.familyControls', { frameworkKey: fw, family });
    const add = rows.filter((r) => !has(r.id));
    setSelected([...selected, ...add].slice(0, 40));
  };
  const Row = ({ c }) => (
    <li key={c.id}>
      <label className="check" style={{ margin: 0 }}>
        <input type="checkbox" id={`aid-ctl-${c.id}`} checked={has(c.id)} onChange={() => toggle(c)} />
        <span className="mono small">{c.ref}</span> <span className="small">{c.title}</span>
        {c.links != null && <Chip tone="teal" title="crosswalk links">↔ {c.links}</Chip>}
      </label>
    </li>
  );
  return (
    <div className="panel inset">
      <div className="toolbar wrap" style={{ marginBottom: 8 }}>
        <div className="segmented" role="tablist">
          {[['search', 'Search'], ['family', 'Family'], ['gaps', 'Coverage gaps']].map(([k, l]) => (
            <button key={k} type="button" role="tab" id={`aid-mode-${k}`} aria-selected={mode === k} className={mode === k ? 'active' : ''} onClick={() => setMode(k)}>{l}</button>
          ))}
        </div>
        {mode !== 'gaps' && (
          <select id="aid-framework" value={fw} onChange={(e) => setFw(e.target.value)}>
            {(fws.data || []).map((f) => <option key={f.key} value={f.key}>{f.name}</option>)}
          </select>
        )}
        {mode === 'search' && <input id="aid-search" className="search" type="search" placeholder="Search controls…" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>
      {COPYRIGHTED.test(fw) && mode !== 'gaps' && <p className="small muted">🔒 This framework's text is licensed — the AI only sees control refs and titles unless licensed text was imported.</p>}
      <ul className="plain aid-pick-list">
        {mode === 'search' && (q.trim().length < 2 ? <li className="muted small">Type at least 2 characters.</li> : list.loading ? <li><Loading /></li> : (list.data || []).map((c) => <Row key={c.id} c={c} />))}
        {mode === 'gaps' && (gaps.loading ? <li><Loading /></li> : (gaps.data || []).map((c) => <Row key={c.id} c={c} />))}
        {mode === 'family' && (fams.loading ? <li><Loading /></li> : (fams.data || []).map((f) => (
          <li key={f.family} className="row-between">
            <span className="small">{f.family} <span className="muted">({f.count})</span></span>
            <button type="button" id={`aid-fam-${f.family}`} className="btn btn-ghost btn-sm" onClick={() => addFamily(f.family)}>＋ Add family</button>
          </li>
        )))}
      </ul>
    </div>
  );
}

/** AI drafting from controls: pick controls → generate → edit/rewrite clauses → save as an AI draft (origin = ai). */
export default function AiDraftModal({ open, onClose, onCreated }) {
  const [step, setStep] = useState('setup');
  const [selected, setSelected] = useState([]);
  const [opts, setOpts] = useState({ title: '', department: '', ownerId: '', audience: 'All employees and contractors', organization: '', instructions: '', includeLinked: false });
  const [draft, setDraft] = useState(null);
  const [blocks, setBlocks] = useState([]);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [rewriteHint, setRewriteHint] = useState('');

  const markdown = blocks.join('\n\n');
  const coverage = useMemo(() => {
    if (!draft) return null;
    const used = new Set(tagsOf(markdown));
    const covered = draft.controls.filter((c) => used.has(c.tag));
    return { covered, missing: draft.controls.filter((c) => !used.has(c.tag)), percent: draft.controls.length ? Math.round((100 * covered.length) / draft.controls.length) : 0 };
  }, [draft, markdown]);
  const byTag = useMemo(() => Object.fromEntries((draft?.controls || []).map((c) => [c.tag, c])), [draft]);

  const generate = async () => {
    setBusy('generate'); setErr('');
    try {
      const r = await mutate('authoring.draft', { ...opts, controlIds: selected.map((c) => c.id) });
      setDraft(r); setBlocks(splitBlocks(r.markdown)); setStep('edit');
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };
  const rewrite = async (i) => {
    setBusy(`rw-${i}`); setErr('');
    try {
      const ids = tagsOf(blocks[i]).map((t) => byTag[t]?.id).filter(Boolean);
      const { text } = await mutate('authoring.rewriteClause', { text: blocks[i], instructions: rewriteHint, controlIds: ids });
      setBlocks(blocks.map((b, j) => (j === i ? text : b)));
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };
  const save = async () => {
    setBusy('save'); setErr('');
    try {
      const r = await mutate('authoring.saveDraft', { title: opts.title, department: opts.department, ownerId: opts.ownerId, markdown, controls: draft.controls.map((c) => ({ tag: c.tag, id: c.id })) });
      onCreated(r);
      setStep('setup'); setDraft(null); setBlocks([]); setSelected([]);
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };

  return (
    <Modal open={open} onClose={onClose} title="✨ Draft a policy from controls" id="ai-draft-modal">
      <div className="aid-wide">
        {err && <div className="banner banner-red">{err}</div>}
        {step === 'setup' ? (
          <>
            <p className="small muted">The AI drafts in your active tone profile. AI drafts always get extra <strong>Tone &amp; Style</strong> and <strong>Legal</strong> review stages.</p>
            <div className="form-grid">
              <label className="field span-2"><span>Policy title</span><input id="aid-title" value={opts.title} onChange={(e) => setOpts({ ...opts, title: e.target.value })} placeholder="Access Control Policy" /></label>
              <label className="field"><span>Department</span><input id="aid-dept" value={opts.department} onChange={(e) => setOpts({ ...opts, department: e.target.value })} /></label>
              <label className="field"><span>Owner (email or user id)</span><input id="aid-owner" value={opts.ownerId} onChange={(e) => setOpts({ ...opts, ownerId: e.target.value })} /></label>
              <label className="field"><span>Audience</span><input id="aid-audience" value={opts.audience} onChange={(e) => setOpts({ ...opts, audience: e.target.value })} /></label>
              <label className="field"><span>Organisation context</span><input id="aid-org" value={opts.organization} onChange={(e) => setOpts({ ...opts, organization: e.target.value })} placeholder="SaaS, 300 staff, AWS, remote-first" /></label>
              <label className="field span-2"><span>Extra instructions</span><input id="aid-instr" value={opts.instructions} onChange={(e) => setOpts({ ...opts, instructions: e.target.value })} placeholder="e.g. MFA for all admin access; quarterly access reviews" /></label>
            </div>
            <ControlPicker selected={selected} setSelected={setSelected} />
            <div className="tag-row">
              <span className="small muted">Selected ({selected.length}/40)</span>
              {selected.map((c) => <button key={c.id} type="button" className="chip chip-indigo aid-chip" id={`aid-sel-${c.id}`} title="Remove" onClick={() => setSelected(selected.filter((x) => x.id !== c.id))}>{c.framework} {c.ref} ✕</button>)}
            </div>
            <label className="check"><input type="checkbox" id="aid-linked" checked={opts.includeLinked} onChange={(e) => setOpts({ ...opts, includeLinked: e.target.checked })} /> Include crosswalk-linked controls (cover other frameworks in one draft)</label>
            <div className="row-end">
              <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
              <button type="button" id="aid-generate" className="btn btn-primary" disabled={!!busy || !opts.title.trim() || !selected.length} onClick={generate}>{busy === 'generate' ? 'Drafting… (up to a minute)' : '✨ Generate draft'}</button>
            </div>
          </>
        ) : (
          <>
            <div className="aid-summary">
              <div><span className="aid-big" style={{ color: coverage.percent >= 90 ? 'var(--green)' : coverage.percent >= 60 ? 'var(--amber)' : 'var(--red)' }}>{coverage.percent}%</span><span className="small muted"> of {draft.controls.length} controls addressed</span></div>
              {draft.toneProfile && <Chip tone="violet">Tone: {draft.toneProfile.name} v{draft.toneProfile.version}</Chip>}
            </div>
            {coverage.missing.length > 0 && (
              <div className="banner banner-amber small">Not addressed: {coverage.missing.map((c) => `${c.framework} ${c.ref}`).join(', ')}. Add a clause ending with its tag (e.g. <span className="mono">[[{coverage.missing[0].tag}]]</span>) or regenerate.</div>
            )}
            <label className="field"><span>Rewrite instructions (optional, used by ↻ Rewrite)</span><input id="aid-rw-hint" value={rewriteHint} onChange={(e) => setRewriteHint(e.target.value)} placeholder="shorter, more direct…" /></label>
            <ol className="aid-blocks">
              {blocks.map((b, i) => {
                const heading = /^#/.test(b);
                const tags = tagsOf(b);
                return (
                  <li key={i} className={heading ? 'aid-heading' : ''}>
                    <textarea id={`aid-block-${i}`} rows={heading ? 1 : Math.min(8, Math.max(2, Math.ceil(b.length / 90)))} value={b} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? e.target.value : x)))} />
                    {!heading && (
                      <div className="aid-block-meta">
                        {tags.length ? tags.map((t) => <Chip key={t} tone={byTag[t] ? 'teal' : 'red'} title={byTag[t]?.title}>{byTag[t] ? `${byTag[t].framework} ${byTag[t].ref}` : `${t}?`}</Chip>) : <span className="small muted">no control</span>}
                        <button type="button" id={`aid-rw-${i}`} className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => rewrite(i)}>{busy === `rw-${i}` ? '…' : '↻ Rewrite'}</button>
                        <button type="button" id={`aid-del-${i}`} className="btn btn-ghost btn-sm danger" onClick={() => setBlocks(blocks.filter((_, j) => j !== i))}>✕</button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            <button type="button" id="aid-add-block" className="btn btn-ghost btn-sm" onClick={() => setBlocks([...blocks, ''])}>＋ Add clause</button>
            <div className="row-end">
              <button type="button" className="btn btn-ghost" onClick={() => setStep('setup')}>← Back</button>
              <button type="button" id="aid-regenerate" className="btn btn-secondary" disabled={!!busy} onClick={generate}>{busy === 'generate' ? 'Drafting…' : 'Regenerate'}</button>
              <button type="button" id="aid-save" className="btn btn-primary" disabled={!!busy || !markdown.trim()} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save as AI draft'}</button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

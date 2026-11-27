import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { mutate } from '../../lib/api';
import { useApi, AsyncView, Chip, Drawer, Modal, Loading, ErrorBox } from '../ui';

const LICENSE_LABEL = { 'CC-BY-SA-4.0': 'CC BY-SA 4.0', 'Apache-2.0': 'Apache 2.0' };
const FW_LABEL = { 'soc2-tsc': 'SOC 2', hipaa: 'HIPAA', 'pci-dss-4': 'PCI DSS', 'nist-800-53r5': 'NIST 800-53' };

export function CoverageChips({ t }) {
  return (
    <div className="tag-row" style={{ margin: 0 }}>
      {Object.entries(t.byFramework || {}).map(([k, n]) => <Chip key={k} tone="indigo" title={`${n} ${FW_LABEL[k] || k} controls mapped directly`}>{FW_LABEL[k] || k} · {n}</Chip>)}
      <Chip tone="teal" title="SCF controls addressed (direct or via crosswalk)">SCF · {t.scfCovered}</Chip>
    </div>
  );
}

export function TemplateCard({ t, onPreview, onUse }) {
  return (
    <article className="tpl-card glass" id={`tpl-${t.id}`}>
      <div className="tpl-card-top">
        <span className="small muted">{t.category}</span>
        <Chip tone="slate" title={t.source_repo}>{LICENSE_LABEL[t.license] || t.license}</Chip>
      </div>
      <h3 className="tpl-title">{t.title}</h3>
      <p className="small muted tpl-summary">{t.summary}</p>
      <CoverageChips t={t} />
      <div className="tpl-foot">
        {t.gapsClosed > 0 ? <span className="tpl-gaps">closes <strong>{t.gapsClosed}</strong> gap{t.gapsClosed === 1 ? '' : 's'}</span> : <span className="small muted">no open gaps</span>}
        <span className="tpl-actions">
          <button type="button" id={`tpl-preview-${t.id}`} className="btn btn-ghost btn-sm" onClick={() => onPreview(t)}>Preview</button>
          {onUse && <button type="button" id={`tpl-use-${t.id}`} className="btn btn-primary btn-sm" onClick={() => onUse(t)}>Use template</button>}
        </span>
      </div>
    </article>
  );
}

export function TemplatePreview({ template, onClose, onUse }) {
  const st = useApi('templates.get', { templateId: template?.id }, { skip: !template });
  return (
    <Drawer open={!!template} title={template?.title || ''} onClose={onClose} id="tpl-preview">
      <>
        {st.loading ? <Loading /> : st.error ? <ErrorBox error={st.error} /> : st.data && (
          <>
            <CoverageChips t={st.data.template} />
            <p className="small muted" style={{ marginTop: 10 }}>{st.data.template.attribution}</p>
            {onUse && <div className="row-end"><button type="button" id="tpl-preview-use" className="btn btn-primary btn-sm" onClick={() => onUse(template)}>Use template</button></div>}
            <div className="markdown tpl-md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{st.data.template.markdown.split('{{company}}').join('[Company]')}</ReactMarkdown>
            </div>
          </>
        )}
      </>
    </Drawer>
  );
}

export function UseTemplateModal({ template, onClose, onCreated }) {
  const [company, setCompany] = useState('');
  const [title, setTitle] = useState('');
  const [tailor, setTailor] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { onCreated(await mutate('templates.instantiate', { templateId: template.id, companyName: company, tailorTone: tailor, title: title || undefined })); }
    catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  return (
    <Modal open={!!template} title={`Use template: ${template?.title || ''}`} onClose={onClose} id="tpl-use-modal">
      <form className="form-grid" onSubmit={submit}>
        <label className="field span-2"><span>Company name</span><input id="tpl-company" required value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Acme Corp" /></label>
        <label className="field span-2"><span>Policy title (optional)</span><input id="tpl-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`${template?.title || ''} Policy`} /></label>
        <label className="check span-2"><input id="tpl-tailor" type="checkbox" checked={tailor} onChange={(e) => setTailor(e.target.checked)} /> Tailor to our tone profile (AI rewrite)</label>
        <p className="small muted span-2">
          {tailor ? 'AI-rewritten drafts are marked ✨ AI and get the extra AI review stages.' : 'Creates a draft marked 📋 Template that follows the normal review chain.'}
          {' '}Controls are pre-mapped as suggestions and a “Source & License” section is appended ({LICENSE_LABEL[template?.license] || template?.license}).
        </p>
        {err && <div className="banner banner-red span-2">{err}</div>}
        <div className="row-end span-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" id="tpl-create" className="btn btn-primary" disabled={busy || !company.trim()}>{busy ? (tailor ? 'Tailoring…' : 'Creating…') : 'Create draft'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Gallery of open-source policy templates (Policies → New → From template). */
export default function TemplateGallery({ onCreated, initialTemplateId }) {
  const st = useApi('templates.list', {});
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [sort, setSort] = useState('gaps');
  const [preview, setPreview] = useState(null);
  const [use, setUse] = useState(null);
  const [init, setInit] = useState(initialTemplateId);
  const all = st.data?.templates || [];
  if (init && all.length) { const t = all.find((x) => x.id === init); setInit(null); if (t) setPreview(t); }
  const cats = useMemo(() => [...new Set(all.map((t) => t.category))].sort(), [all]);
  const list = all
    .filter((t) => (!cat || t.category === cat) && (!q || `${t.title} ${t.summary}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => (sort === 'gaps' ? b.gapsClosed - a.gapsClosed : a.title.localeCompare(b.title)));
  return (
    <div>
      <div className="toolbar wrap">
        <input id="tpl-search" className="search" type="search" placeholder="Search templates…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select id="tpl-cat" value={cat} onChange={(e) => setCat(e.target.value)}><option value="">All categories</option>{cats.map((c) => <option key={c}>{c}</option>)}</select>
        <select id="tpl-sort" value={sort} onChange={(e) => setSort(e.target.value)}><option value="gaps">Most gaps closed</option><option value="title">Title</option></select>
      </div>
      <AsyncView state={{ ...st, data: st.data ? list : st.data }} emptyIcon="📋" emptyTitle="No templates" empty="Run scripts/import-templates.ts to load the gallery.">
        {(rows) => <div className="tpl-grid">{rows.map((t) => <TemplateCard key={t.id} t={t} onPreview={setPreview} onUse={setUse} />)}</div>}
      </AsyncView>
      <TemplatePreview template={preview} onClose={() => setPreview(null)} onUse={(t) => { setPreview(null); setUse(t); }} />
      {use && <UseTemplateModal template={use} onClose={() => setUse(null)} onCreated={(r) => { setUse(null); onCreated?.(r); }} />}
    </div>
  );
}

import { useState } from 'react';
import { mutate } from '../../lib/api';
import { Modal, today } from '../ui';

export function ImportMarkdownModal({ open, onClose, onImported }) {
  const [f, setF] = useState({ title: '', versionLabel: '1.0', effectiveFrom: today(), department: '', jurisdictions: '', markdown: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const res = await mutate('library.importMarkdown', {
        ...f,
        department: f.department || undefined,
        jurisdictions: f.jurisdictions ? f.jurisdictions.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      });
      onImported?.(res);
      onClose();
    } catch (e2) {
      setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setF((s) => ({ ...s, markdown: text, title: s.title || file.name.replace(/\.(md|markdown)$/i, '') }));
  };

  return (
    <Modal open={open} onClose={onClose} title="Import Markdown policy" id="import-md-modal">
      <form className="form-grid" onSubmit={submit}>
        <label className="field"><span>Title</span><input id="import-title" required value={f.title} onChange={set('title')} /></label>
        <label className="field"><span>Version label</span><input id="import-version" required value={f.versionLabel} onChange={set('versionLabel')} /></label>
        <label className="field"><span>Effective from</span><input id="import-effective" type="date" value={f.effectiveFrom} onChange={set('effectiveFrom')} /></label>
        <label className="field"><span>Department</span><input id="import-dept" value={f.department} onChange={set('department')} /></label>
        <label className="field span-2"><span>Jurisdictions (comma-separated)</span><input id="import-juris" placeholder="US, US-CA" value={f.jurisdictions} onChange={set('jurisdictions')} /></label>
        <label className="field span-2"><span>Markdown file</span><input id="import-file" type="file" accept=".md,.markdown,text/markdown,text/plain" onChange={onFile} /></label>
        <label className="field span-2"><span>Markdown</span><textarea id="import-markdown" required rows={10} className="mono" value={f.markdown} onChange={set('markdown')} placeholder={'# Leave Policy\n\n## 1. Scope\nEmployees must…'} /></label>
        {err && <div className="banner banner-red span-2" role="alert">{err}</div>}
        <div className="span-2 row-end">
          <button type="button" id="import-cancel" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" id="import-submit" className="btn btn-primary" disabled={busy}>{busy ? 'Importing…' : 'Import as draft'}</button>
        </div>
      </form>
    </Modal>
  );
}

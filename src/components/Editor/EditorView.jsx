import { useEffect, useMemo, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { callApi, mutate } from '../../lib/api';
import { pmToMarkdown } from '../../lib/pmToMarkdown';
import { useApi, PageHeader, AsyncView, Chip, Loading, ErrorBox, Empty, fmtDate, today } from '../ui';
import { ImportMarkdownModal } from '../Library/ImportMarkdownModal';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inl = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>').replace(/`(.+?)`/g, '<code>$1</code>');

/** Minimal markdown -> HTML for seeding the editor. */
export function mdToHtml(md = '') {
  const out = [];
  let list = null;
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)/))) { close(); out.push(`<h${m[1].length}>${inl(m[2])}</h${m[1].length}>`); }
    else if ((m = line.match(/^\s*[-*+]\s+(.*)/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li><p>${inl(m[1])}</p></li>`); }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li><p>${inl(m[1])}</p></li>`); }
    else if (!line.trim()) close();
    else { close(); out.push(`<p>${inl(line)}</p>`); }
  }
  close();
  return out.join('');
}

function clausesToMarkdown(clauses = []) {
  return [...clauses]
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
    .map((c) => {
      const head = c.heading || c.num ? `${'#'.repeat(Math.min((c.depth ?? 0) + 2, 6))} ${[c.num, c.heading].filter(Boolean).join(' ')}\n\n` : '';
      return head + (c.text || '');
    })
    .join('\n\n');
}

function Toolbar({ editor }) {
  if (!editor) return null;
  const b = (id, label, cmd, active) => (
    <button type="button" id={`tt-${id}`} className={`tt-btn ${active ? 'active' : ''}`} onClick={() => cmd(editor.chain().focus()).run()} title={id}>{label}</button>
  );
  return (
    <div className="tt-toolbar" role="toolbar">
      {b('h2', 'H2', (c) => c.toggleHeading({ level: 2 }), editor.isActive('heading', { level: 2 }))}
      {b('h3', 'H3', (c) => c.toggleHeading({ level: 3 }), editor.isActive('heading', { level: 3 }))}
      {b('bold', 'B', (c) => c.toggleBold(), editor.isActive('bold'))}
      {b('italic', 'I', (c) => c.toggleItalic(), editor.isActive('italic'))}
      {b('bullet', '•', (c) => c.toggleBulletList(), editor.isActive('bulletList'))}
      {b('ordered', '1.', (c) => c.toggleOrderedList(), editor.isActive('orderedList'))}
      {b('quote', '❝', (c) => c.toggleBlockquote(), editor.isActive('blockquote'))}
      {b('undo', '↶', (c) => c.undo(), false)}
      {b('redo', '↷', (c) => c.redo(), false)}
    </div>
  );
}

export function DiffView({ rows }) {
  const changed = rows.filter((r) => r.change !== 'unchanged');
  if (!changed.length) return <Empty icon="=" title="No differences" />;
  return (
    <ul className="diff-list">
      {changed.map((r, i) => (
        <li key={r.clauseId || i} className={`diff-row diff-${r.change}`}>
          <div className="diff-head"><span className="mono">{r.eid}</span> <Chip tone={r.change === 'added' ? 'green' : r.change === 'removed' ? 'red' : 'amber'}>{r.change}</Chip></div>
          {r.before && r.change !== 'added' && <p><del>{r.before}</del></p>}
          {r.after && r.change !== 'removed' && <p><ins>{r.after}</ins></p>}
        </li>
      ))}
    </ul>
  );
}

export function VersionEditor({ doc, version, versions, onChanged, onRequestSubmit, extraSide }) {
  const [status, setStatus] = useState(version.status);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState('');
  const [comment, setComment] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(today());
  const [side, setSide] = useState('events');
  const [diffFrom, setDiffFrom] = useState(versions.find((v) => v.id !== version.id && v.status === 'published')?.id || '');
  const tree = useApi('library.getVersionTree', { versionId: version.id });
  const events = useApi('lifecycle.events', { versionId: version.id });
  const diff = useApi('lifecycle.diff', { fromVersionId: diffFrom, toVersionId: version.id }, { skip: side !== 'diff' || !diffFrom });
  const editable = status === 'draft';

  const editor = useEditor({ extensions: [StarterKit], content: '', editable });
  useEffect(() => { editor?.setEditable(editable); }, [editor, editable]);

  useEffect(() => {
    if (!editor || !tree.data) return;
    let cancelled = false;
    const markdown = clausesToMarkdown(tree.data.clauses);
    editor.commands.setContent(mdToHtml(markdown));
    // Prefer the backend's canonical md -> ProseMirror conversion when available.
    callApi('lifecycle.toProsemirror', { markdown })
      .then((r) => {
        const pm = r?.type === 'doc' ? r : r?.prosemirror;
        if (!cancelled && pm?.type === 'doc' && !editor.isDestroyed) editor.commands.setContent(pm);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [editor, tree.data]);

  const run = async (label, fn) => {
    setBusy(label);
    setMsg(null);
    try {
      const r = await fn();
      setMsg({ tone: 'green', text: `${label} succeeded${r?.status ? ` — status: ${r.status}` : r?.clauseCount != null ? ` — ${r.clauseCount} clauses` : ''}` });
      if (r?.status) setStatus(r.status);
      events.reload();
      onChanged?.();
    } catch (e) {
      setMsg({ tone: 'red', text: `${label} failed: ${e.message}` });
    } finally {
      setBusy('');
    }
  };

  const save = () => run('Save', () => {
    const prosemirror = editor.getJSON();
    return mutate('lifecycle.saveDraft', { versionId: version.id, prosemirror, markdown: pmToMarkdown(prosemirror) });
  });
  const wf = (verb, extra = {}) => run(verb[0].toUpperCase() + verb.slice(1), () => mutate(`lifecycle.${verb}`, { versionId: version.id, comment: comment || undefined, ...extra }));
  const approve = () => {
    const reason = window.prompt('Approving outside the review chain is an admin override. Reason (required):');
    if (reason?.trim()) wf('approve', { override: reason.trim() });
  };

  return (
    <div className="editor-layout">
      <div className="panel glass editor-main">
        <div className="editor-head">
          <div><strong>{doc.title}</strong> <span className="muted">v{version.versionLabel}</span> <Chip>{status}</Chip></div>
          <button type="button" id="editor-save" className="btn btn-primary" onClick={save} disabled={!editable || !!busy || !editor}>{busy === 'Save' ? 'Saving…' : '💾 Save draft'}</button>
        </div>
        {msg && <div className={`banner banner-${msg.tone}`} role="status">{msg.text}</div>}
        {!editable && <div className="banner banner-slate">This version is <strong>{status}</strong> and read-only. Create a new draft to edit.</div>}
        {tree.loading ? <Loading label="Loading content…" /> : tree.error ? <ErrorBox error={tree.error} onRetry={tree.reload} /> : (
          <><Toolbar editor={editor} /><EditorContent editor={editor} className="tiptap-wrap" id="policy-editor" /></>
        )}
      </div>
      <aside className="editor-side">
        {extraSide}
        <div className="panel glass">
          <h2 className="panel-title">Workflow</h2>
          <label className="field"><span>Comment</span><input id="wf-comment" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Optional note" /></label>
          <div className="btn-grid">
            <button type="button" id="wf-submit" className="btn btn-secondary" disabled={!!busy || status !== 'draft'} onClick={() => (onRequestSubmit ? onRequestSubmit() : wf('submit'))}>Submit</button>
            <button type="button" id="wf-approve" className="btn btn-secondary" title="Admin override of the review chain" disabled={!!busy || !['in_review', 'submitted', 'review'].includes(status)} onClick={approve}>Override approve</button>
            <button type="button" id="wf-reject" className="btn btn-danger" disabled={!!busy || !['in_review', 'submitted', 'review'].includes(status)} onClick={() => wf('reject')}>Reject</button>
            <button type="button" id="wf-retire" className="btn btn-danger" disabled={!!busy || status !== 'published'} onClick={() => wf('retire')}>Retire</button>
          </div>
          <label className="field"><span>Effective from</span><input id="wf-effective" type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} /></label>
          <button type="button" id="wf-publish" className="btn btn-primary full" disabled={!!busy || status !== 'approved'} onClick={() => wf('publish', { effectiveFrom })}>🚀 Publish</button>
        </div>
        <div className="panel glass">
          <div className="segmented small" role="tablist">
            <button type="button" role="tab" id="side-events" aria-selected={side === 'events'} className={side === 'events' ? 'active' : ''} onClick={() => setSide('events')}>Events</button>
            <button type="button" role="tab" id="side-diff" aria-selected={side === 'diff'} className={side === 'diff' ? 'active' : ''} onClick={() => setSide('diff')}>Redline</button>
          </div>
          {side === 'events' ? (
            <AsyncView state={events} emptyTitle="No events yet">
              {(rows) => (
                <ol className="timeline">
                  {rows.map((e, i) => (
                    <li key={e.id || i}>
                      <div className="tl-head"><Chip>{e.event || e.toStatus || 'event'}</Chip> <span className="small muted">{fmtDate(e.createdAt || e.created_at)}</span></div>
                      <div className="small">{e.actor || e.actorEmail || e.actor_email || ''} {e.comment ? `— ${e.comment}` : ''}</div>
                    </li>
                  ))}
                </ol>
              )}
            </AsyncView>
          ) : (
            <>
              <label className="field"><span>Compare from</span>
                <select id="diff-from" value={diffFrom} onChange={(e) => setDiffFrom(e.target.value)}>
                  <option value="">Select version…</option>
                  {versions.filter((v) => v.id !== version.id).map((v) => <option key={v.id} value={v.id}>v{v.versionLabel} ({v.status})</option>)}
                </select>
              </label>
              {diffFrom ? <AsyncView state={diff} emptyTitle="No differences">{(rows) => <DiffView rows={rows} />}</AsyncView> : <p className="muted small">Pick a version to see the redline.</p>}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

export function EditorView() {
  const docs = useApi('library.listDocuments', {});
  const [docId, setDocId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [err, setErr] = useState('');
  const detail = useApi('library.getDocument', { documentId: docId }, { skip: !docId });
  const versions = useMemo(() => detail.data?.versions || [], [detail.data]);
  const doc = (docs.data || []).find((d) => d.id === docId);
  const version = versions.find((v) => v.id === versionId);

  const createDraft = async () => {
    setErr('');
    try {
      const from = version || versions.find((v) => v.status === 'published') || versions[0];
      const { versionId: vid } = await mutate('lifecycle.createDraft', { documentId: docId, fromVersionId: from?.id, versionLabel: label || `${from?.versionLabel || '1.0'}-draft` });
      await detail.reload();
      setVersionId(vid);
    } catch (e) {
      setErr(e.message);
    }
  };

  return (
    <section className="fade-in">
      <PageHeader title="Policy Editor" subtitle="Author, review, and publish clause-level policy versions">
        <button type="button" id="editor-import-md" className="btn btn-secondary" onClick={() => setImportOpen(true)}>＋ Import Markdown</button>
      </PageHeader>
      <div className="panel glass toolbar wrap">
        <label className="field inline"><span>Document</span>
          <select id="editor-doc" value={docId} onChange={(e) => { setDocId(e.target.value); setVersionId(''); }} disabled={docs.loading}>
            <option value="">{docs.loading ? 'Loading…' : docs.error ? 'Unavailable' : 'Select a document…'}</option>
            {(docs.data || []).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </label>
        {docId && (
          <label className="field inline"><span>Version</span>
            <select id="editor-version" value={versionId} onChange={(e) => setVersionId(e.target.value)} disabled={detail.loading}>
              <option value="">Select…</option>
              {versions.map((v) => <option key={v.id} value={v.id}>v{v.versionLabel} — {v.status}</option>)}
            </select>
          </label>
        )}
        {docId && (
          <>
            <input id="editor-new-label" className="search narrow" placeholder="New version label" value={label} onChange={(e) => setLabel(e.target.value)} />
            <button type="button" id="editor-create-draft" className="btn btn-secondary" onClick={createDraft} disabled={detail.loading}>New draft{version ? ` from v${version.versionLabel}` : ''}</button>
          </>
        )}
      </div>
      {docs.error && <ErrorBox error={docs.error} onRetry={docs.reload} />}
      {err && <div className="banner banner-red" role="alert">{err}</div>}
      {doc && version ? (
        <VersionEditor key={version.id} doc={doc} version={version} versions={versions} onChanged={detail.reload} />
      ) : (
        <Empty icon="✎" title="Open a version to start editing">Choose a document and version, or create a new draft from the published version.</Empty>
      )}
      <ImportMarkdownModal open={importOpen} onClose={() => setImportOpen(false)} onImported={async (r) => { await docs.reload(); if (r?.documentId) { setDocId(r.documentId); setVersionId(r.versionId || ''); } }} />
    </section>
  );
}

export default EditorView;

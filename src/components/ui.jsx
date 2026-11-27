import { useCallback, useEffect, useState } from 'react';
import { callApi } from '../lib/api';

export function useApi(action, payload, { skip = false } = {}) {
  const key = JSON.stringify(payload ?? {});
  const [state, setState] = useState({ data: null, loading: !skip, error: null });
  const run = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await callApi(action, JSON.parse(key));
      setState({ data, loading: false, error: null });
    } catch (e) {
      setState({ data: null, loading: false, error: e.message || String(e) });
    }
  }, [action, key]);
  useEffect(() => {
    if (!skip) run();
  }, [run, skip]);
  return { ...state, reload: run, setData: (d) => setState((s) => ({ ...s, data: d })) };
}

export function PageHeader({ title, subtitle, children }) {
  return (
    <header className="page-header">
      <div>
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="page-subtitle">{subtitle}</p>}
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  );
}

export function Loading({ label = 'Loading…' }) {
  return (
    <div className="state-box" role="status">
      <span className="spinner" aria-hidden="true" /> {label}
    </div>
  );
}

export function Empty({ icon = '∅', title = 'Nothing here yet', children }) {
  return (
    <div className="state-box empty">
      <div className="state-icon" aria-hidden="true">{icon}</div>
      <strong>{title}</strong>
      {children && <div className="muted">{children}</div>}
    </div>
  );
}

export function ErrorBox({ error, onRetry }) {
  if (!error) return null;
  return (
    <div className="state-box error" role="alert">
      <strong>Something went wrong</strong>
      <div className="muted small">{error}</div>
      {onRetry && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function AsyncView({ state, empty, children, emptyTitle, emptyIcon }) {
  if (state.loading) return <Loading />;
  if (state.error) return <ErrorBox error={state.error} onRetry={state.reload} />;
  const d = state.data;
  if (d == null || (Array.isArray(d) && d.length === 0))
    return <Empty title={emptyTitle} icon={emptyIcon}>{empty}</Empty>;
  return children(d);
}

const STATUS_TONE = {
  published: 'green', approved: 'teal', in_review: 'amber', submitted: 'amber', review: 'amber',
  draft: 'slate', retired: 'red', rejected: 'red', open: 'amber', in_progress: 'teal',
  resolved: 'green', closed: 'slate', contradiction: 'red', confirmed: 'red', dismissed: 'slate', pending: 'amber',
};

export function Chip({ tone, children, title }) {
  const t = tone || STATUS_TONE[String(children).toLowerCase()] || 'slate';
  return <span className={`chip chip-${t}`} title={title}>{children}</span>;
}

export function Drawer({ open, title, onClose, children, id = 'drawer' }) {
  if (!open) return null;
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer glass" id={id} onClick={(e) => e.stopPropagation()} aria-label={title}>
        <div className="drawer-head">
          <h2>{title}</h2>
          <button type="button" id={`${id}-close`} className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}

export function Modal({ open, title, onClose, children, id = 'modal' }) {
  if (!open) return null;
  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <div className="modal glass" role="dialog" aria-label={title} id={id} onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <h2>{title}</h2>
          <button type="button" id={`${id}-close`} className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export const fmtDate = (d) => (d ? String(d).slice(0, 10) : '—');
export const today = () => new Date().toISOString().slice(0, 10);

export function Restricted() {
  return (
    <Empty icon="🔐" title="Access restricted">
      This area is reserved for administrators.
    </Empty>
  );
}

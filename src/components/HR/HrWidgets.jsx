import { useEffect, useRef, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { Modal } from '../ui';

/** Pre-chat privacy notice: first-use modal + reusable content for the persistent footer link. */
export function PrivacyNotice({ open, status, onAccept, onClose, accepting }) {
  if (!status) return null;
  const mustAccept = !status.accepted;
  return (
    <Modal open={open} title="Before you ask: privacy & logging" onClose={mustAccept ? () => {} : onClose} id="privacy-notice">
      <div className="privacy-notice">
        <ul className="privacy-points">
          <li><span aria-hidden="true">📝</span><div><strong>Your questions are logged.</strong> Each question and answer is stored so HR can improve policies and check answers are correct.</div></li>
          <li><span aria-hidden="true">⏳</span><div><strong>Kept for {status.retentionDays} days.</strong> Logs are deleted automatically after that, unless they are linked to an open HR ticket or a legal hold.</div></li>
          <li><span aria-hidden="true">👀</span><div><strong>Who can see them.</strong> {status.visibleTo}</div></li>
          <li><span aria-hidden="true">🤝</span><div><strong>Sensitive topics go to a person.</strong> Questions about harassment, discrimination, safety, medical leave and similar issues open a confidential HR ticket.</div></li>
        </ul>
        {(status.hrContact || status.ethicsHotline) && (
          <div className="privacy-contacts">
            {status.hrContact && <div><span className="muted">HR contact</span> {status.hrContact}</div>}
            {status.ethicsHotline && <div><span className="muted">Anonymous ethics hotline</span> {status.ethicsHotline}</div>}
          </div>
        )}
        <p className="muted small">{status.disclaimer}</p>
        <div className="modal-actions">
          {mustAccept ? (
            <button type="button" id="privacy-accept" className="btn btn-primary" onClick={onAccept} disabled={accepting}>
              {accepting ? 'Saving…' : 'I understand — start chatting'}
            </button>
          ) : (
            <>
              <span className="muted small">Accepted {String(status.acceptedAt || '').slice(0, 10)}</span>
              <button type="button" id="privacy-close" className="btn btn-ghost" onClick={onClose}>Close</button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Loads notice status; opens the modal on first use. API failures don't block the UI (the server enforces). */
export function usePrivacyNotice() {
  const [status, setStatus] = useState(null);
  const [open, setOpen] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const load = async () => {
    try {
      const s = await callApi('privacy.status');
      setStatus(s);
      if (s && !s.accepted) setOpen(true);
    } catch { /* backend unavailable: server-side gate still applies */ }
  };
  useEffect(() => { load(); }, []);
  const accept = async () => {
    setAccepting(true);
    try {
      await mutate('privacy.accept', { version: status?.version });
      setStatus((s) => ({ ...s, accepted: true, acceptedAt: new Date().toISOString() }));
      setOpen(false);
    } catch (e) {
      alert(`Could not record acceptance: ${e.message}`);
    } finally { setAccepting(false); }
  };
  return { status, open, accepting, accept, show: () => (status ? setOpen(true) : load().then(() => setOpen(true))), close: () => setOpen(false), require: () => { if (!status) { load(); return; } setStatus((s) => ({ ...s, accepted: false })); setOpen(true); } };
}

/** Bell with unread count; dropdown list; marks read on open/click. Polls every 60s. */
export function NotificationsBell() {
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const load = () => callApi('notifications.list', { limit: 30 }).then((r) => setItems(Array.isArray(r) ? r : [])).catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const unread = items.filter((n) => !n.read).length;
  const markAll = async () => {
    setItems((xs) => xs.map((n) => ({ ...n, read: true })));
    mutate('notifications.markRead', { all: true }).catch(() => {});
  };
  const go = (n) => {
    if (!n.read) mutate('notifications.markRead', { id: n.id }).catch(() => {});
    setItems((xs) => xs.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
    setOpen(false);
    if (n.link) window.location.assign(`#${n.link.replace(/^#/, '')}`);
  };
  return (
    <div className="notif" ref={ref}>
      <button type="button" id="notifications-bell" className={`notif-bell ${unread ? 'has-unread' : ''}`} onClick={() => setOpen((o) => !o)}
        aria-label={unread ? `${unread} unread notifications` : 'Notifications'} aria-expanded={open}>
        <span aria-hidden="true">🔔</span>
        {unread > 0 && <span className="notif-count">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel glass" role="menu">
          <div className="notif-head">
            <strong>Notifications</strong>
            {unread > 0 && <button type="button" id="notifications-mark-all" className="btn btn-ghost btn-sm" onClick={markAll}>Mark all read</button>}
          </div>
          {items.length === 0 ? <p className="muted small notif-empty">You're all caught up.</p> : (
            <ul>
              {items.map((n) => (
                <li key={n.id}>
                  <button type="button" id={`notification-${n.id}`} className={`notif-item ${n.read ? '' : 'unread'}`} onClick={() => go(n)}>
                    <span className="notif-title">{n.title}</span>
                    {n.body && <span className="notif-body">{n.body}</span>}
                    <span className="notif-time">{String(n.created_at || '').slice(0, 16).replace('T', ' ')}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

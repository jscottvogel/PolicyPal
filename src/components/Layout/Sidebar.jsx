import { useAuth } from '../../context/AuthContext';
import { NotificationsBell } from '../HR/HrWidgets';

/**
 * Persona navigation. `who`: 'all' (everyone), 'reviewer' (area/role reviewers and admins), 'hr' (HR admins + admins), 'admin'.
 * `section` groups items in the sidebar. Legacy views stay routable via ALIASES.
 */
export const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: '◈', who: 'admin', section: 'Workspace' },
  { id: 'chat', label: 'Ask', icon: '💬', who: 'all', section: 'Workspace' },
  { id: 'policies', label: 'Policies', icon: '📚', who: 'all', section: 'Workspace' },
  { id: 'acknowledgements', label: 'My Acknowledgements', icon: '✍', who: 'all', section: 'Workspace' },
  { id: 'tickets', label: 'My Tickets', icon: '🎫', who: 'all', section: 'Workspace' },
  { id: 'exceptions', label: 'Exceptions', icon: '🛂', who: 'all', section: 'Workspace' },
  { id: 'my-reviews', label: 'My Reviews', icon: '📝', who: 'reviewer', section: 'Workspace', badge: true },
  { id: 'reviews', label: 'Reviews', icon: '🗂', who: 'admin', section: 'Governance' },
  { id: 'ack-admin', label: 'Acknowledgements', icon: '📋', who: 'hr', section: 'Governance' },
  { id: 'compliance', label: 'Compliance', icon: '🛡', who: 'admin', section: 'Governance' },
  { id: 'settings', label: 'Settings', icon: '⚙', who: 'admin', section: 'Governance' },
  { id: 'profile', label: 'Profile', icon: '👤', who: 'all', section: 'Account' },
];

/** Old hash routes -> where they live now (reused inside the new pages). */
export const ALIASES = { library: 'policies', editor: 'policies', conflicts: 'policies', rules: 'settings', escalations: 'settings', scorecard: 'dashboard' };

export const canSee = (n, { isAdmin, isReviewer, isHrAdmin }) => n.who === 'all' || isAdmin || (n.who === 'reviewer' && isReviewer) || (n.who === 'hr' && isHrAdmin);

export function Sidebar({ onSignOut, activeTab, setActiveTab, isOpen, onClose, theme, onToggleTheme }) {
  const { user, isAdmin, isHrAdmin, isReviewer, openTasks } = useAuth();
  const name = user?.signInDetails?.loginId || user?.username || 'User';
  const items = NAV.filter((n) => canSee(n, { isAdmin, isReviewer, isHrAdmin }));

  return (
    <aside className={`sidebar glass ${isOpen ? 'open' : ''}`}>
      <div className="sidebar-header">
        <div className="brand">
          <img src="/PolicyPal.png" alt="" className="brand-logo" />
          <span className="brand-name">Policy<span>Pal</span></span>
        </div>
        <NotificationsBell />
        <button type="button" id="sidebar-close" className="mobile-close-btn" onClick={onClose} aria-label="Close menu">×</button>
      </div>

      <nav className="sidebar-nav" aria-label="Main">
        {items.map((n, i) => (
          <div key={n.id}>
            {n.section !== items[i - 1]?.section && i > 0 && <div className="nav-section">{n.section}</div>}
            <button
              type="button"
              id={`nav-${n.id}`}
              className={`nav-item ${activeTab === n.id ? 'active' : ''}`}
              aria-current={activeTab === n.id ? 'page' : undefined}
              onClick={() => { setActiveTab(n.id); onClose?.(); }}
            >
              <span className="nav-icon" aria-hidden="true">{n.icon}</span>
              <span>{n.label}</span>
              {n.badge && openTasks > 0 && <span className="nav-badge" aria-label={`${openTasks} waiting`}>{openTasks}</span>}
            </button>
          </div>
        ))}
      </nav>

      <div className="sidebar-footer">
        <button type="button" id="theme-toggle" className="theme-toggle" onClick={onToggleTheme} aria-label="Toggle color theme">
          {theme === 'dark' ? '☀ Light mode' : '☾ Dark mode'}
        </button>
        <div className="user-profile">
          <div className="user-avatar">{name[0].toUpperCase()}</div>
          <div className="user-details">
            <span className="user-name">{name}</span>
            {isAdmin ? <span className="user-badge">Admin</span> : isReviewer ? <span className="user-badge">Reviewer</span> : null}
          </div>
        </div>
        <button type="button" id="sign-out" onClick={onSignOut} className="sign-out-btn">Sign Out</button>
      </div>
    </aside>
  );
}

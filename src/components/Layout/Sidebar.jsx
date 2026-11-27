import { useAuth } from '../../context/AuthContext';

export const NAV = [
  { id: 'chat', label: 'Ask', icon: '💬' },
  { id: 'library', label: 'Library', icon: '📚' },
  { id: 'scorecard', label: 'Scorecard', icon: '📊' },
  { id: 'editor', label: 'Editor', icon: '✎', admin: true },
  { id: 'compliance', label: 'Compliance', icon: '🛡', admin: true },
  { id: 'conflicts', label: 'Conflicts', icon: '⚡', admin: true },
  { id: 'escalations', label: 'Escalations', icon: '🙋', admin: true },
  { id: 'rules', label: 'Rules', icon: '⚖', admin: true },
  { id: 'profile', label: 'Profile', icon: '👤' },
];

export function Sidebar({ onSignOut, activeTab, setActiveTab, isOpen, onClose, theme, onToggleTheme }) {
  const { user, isAdmin } = useAuth();
  const name = user?.signInDetails?.loginId || user?.username || 'User';

  return (
    <aside className={`sidebar glass ${isOpen ? 'open' : ''}`}>
      <div className="sidebar-header">
        <div className="brand">
          <img src="/PolicyPal.png" alt="" className="brand-logo" />
          <span className="brand-name">Policy<span>Pal</span></span>
        </div>
        <button type="button" id="sidebar-close" className="mobile-close-btn" onClick={onClose} aria-label="Close menu">×</button>
      </div>

      <nav className="sidebar-nav" aria-label="Main">
        {NAV.filter((n) => !n.admin || isAdmin).map((n, i, arr) => (
          <div key={n.id}>
            {n.admin && !arr[i - 1]?.admin && <div className="nav-section">Administration</div>}
            {!n.admin && arr[i - 1]?.admin && <div className="nav-section">Account</div>}
            <button
              type="button"
              id={`nav-${n.id}`}
              className={`nav-item ${activeTab === n.id ? 'active' : ''}`}
              aria-current={activeTab === n.id ? 'page' : undefined}
              onClick={() => { setActiveTab(n.id); onClose?.(); }}
            >
              <span className="nav-icon" aria-hidden="true">{n.icon}</span>
              <span>{n.label}</span>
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
            {isAdmin && <span className="user-badge">Admin</span>}
          </div>
        </div>
        <button type="button" id="sign-out" onClick={onSignOut} className="sign-out-btn">Sign Out</button>
      </div>
    </aside>
  );
}

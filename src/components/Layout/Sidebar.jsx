import { useAuth } from '../../context/AuthContext';
import { NotificationsBell } from '../HR/HrWidgets';
import { useI18n, LANGS } from '../../i18n';
import { mutate } from '../../lib/api';

/**
 * Persona navigation. `who`: 'all' (everyone), 'manager' (people managers + HR admins), 'reviewer' (area/role reviewers and admins), 'hr' (HR admins + admins), 'admin'.
 * `section` groups items in the sidebar. Legacy views stay routable via ALIASES.
 */
export const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: '◈', who: 'admin', section: 'Workspace' },
  { id: 'chat', label: 'Ask', icon: '💬', who: 'all', section: 'Workspace' },
  { id: 'policies', label: 'Policies', icon: '📚', who: 'all', section: 'Workspace' },
  { id: 'acknowledgements', label: 'My Acknowledgements', icon: '✍', who: 'all', section: 'Workspace' },
  { id: 'tickets', label: 'My Tickets', icon: '🎫', who: 'all', section: 'Workspace' },
  { id: 'exceptions', label: 'Exceptions', icon: '🛂', who: 'all', section: 'Workspace' },
  { id: 'team', label: 'My Team', icon: '👥', who: 'manager', section: 'Workspace' },
  { id: 'my-reviews', label: 'My Reviews', icon: '📝', who: 'reviewer', section: 'Workspace', badge: true },
  { id: 'reviews', label: 'Reviews', icon: '🗂', who: 'admin', section: 'Governance' },
  { id: 'ack-admin', label: 'Acknowledgements', icon: '📋', who: 'hr', section: 'Governance' },
  { id: 'compliance', label: 'Compliance', icon: '🛡', who: 'admin', section: 'Governance' },
  { id: 'settings', label: 'Settings', icon: '⚙', who: 'admin', section: 'Governance' },
  { id: 'profile', label: 'Profile', icon: '👤', who: 'all', section: 'Account' },
];

/** Old hash routes -> where they live now (reused inside the new pages). */
export const ALIASES = { library: 'policies', editor: 'policies', conflicts: 'policies', rules: 'settings', escalations: 'settings', scorecard: 'dashboard' };

export const canSee = (n, { isAdmin, isReviewer, isHrAdmin, isManager }) => n.who === 'all' || isAdmin || (n.who === 'reviewer' && isReviewer) || (n.who === 'hr' && isHrAdmin) || (n.who === 'manager' && (isManager || isHrAdmin));

export function Sidebar({ onSignOut, activeTab, setActiveTab, isOpen, onClose, theme, onToggleTheme }) {
  const { user, isAdmin, isHrAdmin, isReviewer, isManager, openTasks } = useAuth();
  const { t, lang, setLang } = useI18n();
  const name = user?.signInDetails?.loginId || user?.username || 'User';
  const items = NAV.filter((n) => canSee(n, { isAdmin, isReviewer, isHrAdmin, isManager }));
  const changeLang = (l) => {
    setLang(l);
    mutate('profile.upsert', { preferredLanguage: l }).catch(() => { /* local preference still applies */ });
  };

  return (
    <aside className={`sidebar glass ${isOpen ? 'open' : ''}`}>
      <div className="sidebar-header">
        <div className="brand">
          <img src="/PolicyPal.png" alt="" className="brand-logo" />
          <span className="brand-name">Policy<span>Pal</span></span>
        </div>
        <NotificationsBell />
        <button type="button" id="sidebar-close" className="mobile-close-btn" onClick={onClose} aria-label={t('sidebar.closeMenu')}>×</button>
      </div>

      <nav className="sidebar-nav" aria-label="Main">
        {items.map((n, i) => (
          <div key={n.id}>
            {n.section !== items[i - 1]?.section && i > 0 && <div className="nav-section">{t(`nav.sections.${n.section}`)}</div>}
            <button
              type="button"
              id={`nav-${n.id}`}
              className={`nav-item ${activeTab === n.id ? 'active' : ''}`}
              aria-current={activeTab === n.id ? 'page' : undefined}
              onClick={() => { setActiveTab(n.id); onClose?.(); }}
            >
              <span className="nav-icon" aria-hidden="true">{n.icon}</span>
              <span>{t(`nav.${n.id}`)}</span>
              {n.badge && openTasks > 0 && <span className="nav-badge" aria-label={t('nav.waiting', { n: openTasks })}>{openTasks}</span>}
            </button>
          </div>
        ))}
      </nav>

      <div className="sidebar-footer">
        <label className="lang-switch" htmlFor="lang-select">
          <span aria-hidden="true">🌐</span>
          <span className="sr-only">{t('lang.label')}</span>
          <select id="lang-select" value={lang} onChange={(e) => changeLang(e.target.value)} aria-label={t('lang.label')}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
          </select>
        </label>
        <button type="button" id="theme-toggle" className="theme-toggle" onClick={onToggleTheme} aria-label={t('sidebar.toggleTheme')}>
          {theme === 'dark' ? t('sidebar.lightMode') : t('sidebar.darkMode')}
        </button>
        <div className="user-profile">
          <div className="user-avatar">{name[0].toUpperCase()}</div>
          <div className="user-details">
            <span className="user-name">{name}</span>
            {isAdmin ? <span className="user-badge">{t('sidebar.admin')}</span> : isReviewer ? <span className="user-badge">{t('sidebar.reviewer')}</span> : isManager ? <span className="user-badge">{t('sidebar.manager')}</span> : null}
          </div>
        </div>
        <button type="button" id="sign-out" onClick={onSignOut} className="sign-out-btn">{t('sidebar.signOut')}</button>
      </div>
    </aside>
  );
}

import { lazy, Suspense, useEffect, useState } from 'react';
import { Authenticator } from '@aws-amplify/ui-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { Sidebar, NAV, ALIASES } from './components/Layout/Sidebar';
import { ChatInterface } from './components/Chat/ChatInterface';
import { Loading, Restricted } from './components/ui';
import './App.css';

const DashboardPage = lazy(() => import('./components/Dashboard/DashboardPage'));
const PoliciesPage = lazy(() => import('./components/Policies/PoliciesPage'));
const MyReviews = lazy(() => import('./components/Reviews/MyReviews'));
const ReviewsAdmin = lazy(() => import('./components/Reviews/ReviewsAdmin'));
const ComplianceView = lazy(() => import('./components/Compliance/ComplianceView'));
const SettingsPage = lazy(() => import('./components/Settings/SettingsPage'));
const ProfileView = lazy(() => import('./components/Profile/ProfileView'));

const VIEWS = { dashboard: DashboardPage, policies: PoliciesPage, 'my-reviews': MyReviews, reviews: ReviewsAdmin, compliance: ComplianceView, settings: SettingsPage, profile: ProfileView };
const resolve = (h) => (h === 'chat' || h in VIEWS ? h : ALIASES[h] || null);

function useTheme() {
  const [theme, setTheme] = useState(() => localStorage.getItem('pp-theme') || 'dark');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('pp-theme', theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))];
}

function AppContent({ signOut, theme, toggleTheme }) {
  const { isAdmin, loading } = useAuth();
  const [activeTab, setActiveTab] = useState(() => resolve(location.hash.slice(1)) || '');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  useEffect(() => { if (!activeTab && !loading) setActiveTab(isAdmin ? 'dashboard' : 'chat'); }, [activeTab, loading, isAdmin]);
  useEffect(() => { if (activeTab) history.replaceState(null, '', `#${activeTab}`); }, [activeTab]);
  useEffect(() => {
    const onHash = () => { const h = resolve(location.hash.slice(1)); if (h) setActiveTab(h); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const nav = NAV.find((n) => n.id === activeTab);
  const restricted = nav?.who === 'admin' && !loading && !isAdmin;
  const View = VIEWS[activeTab];

  return (
    <div className="app-layout">
      <div className="bg-orbs" aria-hidden="true"><span /><span /><span /></div>
      <div className="mobile-header glass">
        <button type="button" id="mobile-menu" className="mobile-menu-btn" onClick={() => setIsSidebarOpen(true)} aria-label="Open menu">☰</button>
        <span className="brand-name">Policy<span>Pal</span></span>
        <span style={{ width: 40 }} />
      </div>

      <Sidebar onSignOut={signOut} activeTab={activeTab} setActiveTab={setActiveTab} isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} theme={theme} onToggleTheme={toggleTheme} />
      {isSidebarOpen && <div className="sidebar-overlay" onClick={() => setIsSidebarOpen(false)} />}

      <main className={`main-content ${activeTab === 'chat' ? 'is-chat' : ''}`} key={activeTab}>
        {restricted ? (
          <Restricted />
        ) : activeTab === 'chat' ? (
          <ChatInterface />
        ) : View ? (
          <Suspense fallback={<Loading label="Loading view…" />}><View /></Suspense>
        ) : null}
      </main>
    </div>
  );
}

function App() {
  const [theme, toggleTheme] = useTheme();
  return (
    <Authenticator
      components={{ Header: () => <div className="auth-brand"><img src="/PolicyPal.png" alt="" /><span className="brand-name">Policy<span>Pal</span></span></div> }}
    >
      {({ signOut }) => (
        <AuthProvider>
          <AppContent signOut={signOut} theme={theme} toggleTheme={toggleTheme} />
        </AuthProvider>
      )}
    </Authenticator>
  );
}

export default App;

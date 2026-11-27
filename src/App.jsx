import { lazy, Suspense, useEffect, useState } from 'react';
import { Authenticator } from '@aws-amplify/ui-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { Sidebar, NAV } from './components/Layout/Sidebar';
import { ChatInterface } from './components/Chat/ChatInterface';
import { Loading, Restricted } from './components/ui';
import './App.css';

const LibraryView = lazy(() => import('./components/Library/LibraryView'));
const EditorView = lazy(() => import('./components/Editor/EditorView'));
const ComplianceView = lazy(() => import('./components/Compliance/ComplianceView'));
const ConflictsView = lazy(() => import('./components/Conflicts/ConflictsView'));
const EscalationsView = lazy(() => import('./components/Escalations/EscalationsView'));
const RulesView = lazy(() => import('./components/Rules/RulesView'));
const ProfileView = lazy(() => import('./components/Profile/ProfileView'));
const ScorecardView = lazy(() => import('./components/Scorecard/ScorecardView'));

const VIEWS = { library: LibraryView, editor: EditorView, compliance: ComplianceView, conflicts: ConflictsView, escalations: EscalationsView, rules: RulesView, profile: ProfileView, scorecard: ScorecardView };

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
  const [activeTab, setActiveTab] = useState(() => (location.hash.slice(1) in VIEWS || location.hash === '#chat' ? location.hash.slice(1) : 'chat'));
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  useEffect(() => { history.replaceState(null, '', `#${activeTab}`); }, [activeTab]);
  useEffect(() => {
    const onHash = () => { const h = location.hash.slice(1); if (h in VIEWS || h === 'chat') setActiveTab(h); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const nav = NAV.find((n) => n.id === activeTab);
  const restricted = nav?.admin && !isAdmin && !loading;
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

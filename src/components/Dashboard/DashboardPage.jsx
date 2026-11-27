import { lazy, Suspense, useMemo } from 'react';
import { useApi, PageHeader, Loading, Chip } from '../ui';
import { useAuth } from '../../context/AuthContext';
import { TierChip } from '../Reviews/ReviewParts';

const ScorecardView = lazy(() => import('../Scorecard/ScorecardView'));

const go = (tab) => { location.hash = tab; };

/** Admin landing page: pipeline tiles, my reviews, stuck reviews and the compliance scorecard. */
export default function DashboardPage() {
  const { openTasks } = useAuth();
  const ws = useApi('reviews.workspace', {});
  const open = useApi('reviews.listOpen', { status: 'open' });
  const counts = useMemo(() => (ws.data || []).reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}), [ws.data]);
  const stale = (open.data || []).filter((r) => Date.now() - new Date(r.createdAt).getTime() > 7 * 864e5);
  const tiles = [
    ['draft', 'Drafts', '✎', 'policies'], ['review', 'In review', '⏳', 'reviews'], ['approved', 'Approved', '✓', 'policies'], ['published', 'Published', '📗', 'policies'],
  ];
  return (
    <section className="fade-in">
      <PageHeader title="Dashboard" subtitle="Policy pipeline, reviews and compliance posture" />
      <div className="stat-grid">
        {tiles.map(([k, l, icon, tab]) => (
          <button type="button" key={k} id={`dash-${k}`} className="stat-card glass" onClick={() => go(tab)}>
            <span className="stat-icon" aria-hidden="true">{icon}</span>
            <span className="stat-value">{ws.loading ? '…' : counts[k] || 0}</span>
            <span className="stat-label">{l}</span>
          </button>
        ))}
        <button type="button" id="dash-mine" className="stat-card glass accent" onClick={() => go('my-reviews')}>
          <span className="stat-icon" aria-hidden="true">📝</span>
          <span className="stat-value">{openTasks}</span>
          <span className="stat-label">Waiting on me</span>
        </button>
      </div>

      {stale.length > 0 && (
        <div className="panel glass">
          <h2 className="panel-title">Reviews open more than 7 days</h2>
          <ul className="plain">
            {stale.slice(0, 8).map((r) => (
              <li key={r.id} className="tl-head">
                <span><strong>{r.title}</strong> <span className="muted">v{r.versionLabel}</span> <TierChip tier={r.tier} /></span>
                <Chip tone="amber">stage {r.currentStage + 1}/{r.chain.length}: {r.chain[r.currentStage]?.name}</Chip>
              </li>
            ))}
          </ul>
          <button type="button" id="dash-all-reviews" className="btn btn-ghost btn-sm" onClick={() => go('reviews')}>Open Reviews →</button>
        </div>
      )}

      <Suspense fallback={<Loading />}><ScorecardView /></Suspense>
    </section>
  );
}

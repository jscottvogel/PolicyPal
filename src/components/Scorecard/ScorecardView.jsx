import { useEffect, useMemo, useState } from 'react';
import { callApi, mutate } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useApi, PageHeader, Loading, ErrorBox, Chip, fmtDate } from '../ui';
import './Scorecard.css';

const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const toneFor = (s) => (s >= 75 ? 'good' : s >= 50 ? 'warn' : 'bad');

function Gauge({ score, breakdown }) {
  const r = 78, c = Math.PI * r; // half circle
  const v = Math.max(0, Math.min(100, score ?? 0));
  return (
    <div className={`sc-gauge tone-${toneFor(v)}`}>
      <svg viewBox="0 0 200 120" role="img" aria-label={`Overall posture score ${v} of 100`}>
        <defs>
          <linearGradient id="sc-grad" x1="0" x2="1">
            <stop offset="0%" stopColor="hsl(354 78% 62%)" />
            <stop offset="50%" stopColor="hsl(38 92% 56%)" />
            <stop offset="100%" stopColor="hsl(152 62% 48%)" />
          </linearGradient>
        </defs>
        <path d="M22 100 A78 78 0 0 1 178 100" className="sc-gauge-track" />
        <path d="M22 100 A78 78 0 0 1 178 100" className="sc-gauge-fill" stroke="url(#sc-grad)"
          style={{ strokeDasharray: c, strokeDashoffset: c * (1 - v / 100) }} />
        <text x="100" y="92" textAnchor="middle" className="sc-gauge-value">{v.toFixed(1)}</text>
        <text x="100" y="112" textAnchor="middle" className="sc-gauge-label">POSTURE SCORE</text>
      </svg>
      {breakdown && (
        <ul className="sc-components">
          {Object.entries(breakdown.components).map(([k, val]) => (
            <li key={k}>
              <span>{k}</span>
              <span className="sc-bar"><i style={{ width: `${val ?? 0}%` }} /></span>
              <b>{val == null ? 'n/a' : val.toFixed(0)}</b>
              <small>×{breakdown.weights[k]}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Sparkline({ points, width = 260, height = 56 }) {
  if (!points?.length) return <div className="muted small">No snapshots yet.</div>;
  const vals = points.map((p) => p.overallScore);
  const min = Math.min(...vals, 0), max = Math.max(...vals, 100);
  const x = (i) => (points.length === 1 ? width / 2 : (i / (points.length - 1)) * (width - 8) + 4);
  const y = (v) => height - 4 - ((v - min) / (max - min || 1)) * (height - 8);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.overallScore).toFixed(1)}`).join(' ');
  const area = `${d} L${x(points.length - 1).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z`;
  return (
    <svg className="sc-spark" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Score trend">
      <path d={area} className="sc-spark-area" />
      <path d={d} className="sc-spark-line" />
      {points.map((p, i) => (
        <circle key={i} cx={x(i)} cy={y(p.overallScore)} r="2.6" className="sc-spark-dot">
          <title>{`${fmtDate(p.createdAt)} · ${p.overallScore} (${p.trigger})`}</title>
        </circle>
      ))}
    </svg>
  );
}

function Trend({ v }) {
  if (v == null) return <span className="sc-trend flat" title="No previous snapshot">—</span>;
  if (Math.abs(v) < 0.05) return <span className="sc-trend flat">→ 0</span>;
  return <span className={`sc-trend ${v > 0 ? 'up' : 'down'}`}>{v > 0 ? '▲' : '▼'} {Math.abs(v).toFixed(1)}</span>;
}

function Stat({ label, value, tone }) {
  return (
    <div className={`sc-stat ${tone ? `tone-${tone}` : ''}`}>
      <span className="sc-stat-value">{value}</span>
      <span className="sc-stat-label">{label}</span>
    </div>
  );
}

function Card({ title, icon, children, id }) {
  return (
    <section className="sc-card glass" id={id}>
      <h2 className="sc-card-title"><span aria-hidden="true">{icon}</span> {title}</h2>
      {children}
    </section>
  );
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function ScorecardView() {
  const { isAdmin } = useAuth();
  const [department, setDepartment] = useState('');
  const payload = useMemo(() => (department ? { department } : {}), [department]);
  const sc = useApi('scorecard.get', payload);
  const scope = department ? `dept:${department}` : 'org';
  const hist = useApi('scorecard.history', { scope, limit: 30 });
  const [depts, setDepts] = useState([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (isAdmin) callApi('scorecard.departments').then(setDepts).catch(() => setDepts([]));
  }, [isAdmin]);

  const snapshot = async () => {
    setBusy('snap'); setMsg('');
    try {
      const r = await mutate('scorecard.snapshot', { trigger: 'manual', ...payload });
      setMsg(`Snapshot saved (${r.overallScore}).`);
      hist.reload(); sc.reload();
    } catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };
  const exportCsv = async () => {
    setBusy('csv'); setMsg('');
    try {
      const { csv } = await callApi('scorecard.exportCsv', payload);
      download(`policypal-scorecard-${department || 'org'}-${new Date().toISOString().slice(0, 10)}.csv`, csv);
    } catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };
  const openGap = (ref) => {
    try { sessionStorage.setItem('pp-compliance-focus', ref); } catch { /* ignore */ }
    location.hash = '#compliance';
  };

  const d = sc.data;
  const scopeLabel = d?.department ? `Department: ${d.department}` : 'Organization-wide';

  return (
    <div className="page sc-page">
      <div className="sc-print-header" aria-hidden="true">
        <img src="/PolicyPal.png" alt="" />
        <div>
          <strong>PolicyPal — Compliance Posture Report</strong>
          <span>{scopeLabel} · Generated {d ? new Date(d.generatedAt).toLocaleString() : ''}</span>
        </div>
      </div>

      <PageHeader title="Compliance Scorecard" subtitle={`${scopeLabel} posture across frameworks, policy health and answer quality`}>
        {isAdmin && (
          <select id="sc-department" className="input sc-select" value={department} onChange={(e) => setDepartment(e.target.value)} aria-label="Department filter">
            <option value="">All departments (org)</option>
            {depts.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        )}
        {isAdmin && (
          <button type="button" id="sc-snapshot" className="btn btn-ghost" onClick={snapshot} disabled={!!busy}>
            {busy === 'snap' ? 'Saving…' : '📸 Take snapshot'}
          </button>
        )}
        <button type="button" id="sc-export" className="btn btn-ghost" onClick={exportCsv} disabled={!!busy || !d}>
          {busy === 'csv' ? 'Exporting…' : '⬇ Export CSV'}
        </button>
        <button type="button" id="sc-print" className="btn btn-primary" onClick={() => window.print()} disabled={!d}>🖨 Print / Save PDF</button>
      </PageHeader>
      {msg && <div className="sc-msg" role="status">{msg}</div>}

      {sc.loading && !d ? <Loading label="Computing scorecard…" /> : sc.error ? <ErrorBox error={sc.error} onRetry={sc.reload} /> : d && (
        <>
          <div className="sc-hero">
            <section className="sc-card glass sc-hero-gauge">
              <Gauge score={d.overallScore} breakdown={d.scoreBreakdown} />
              {d.previous && (
                <div className="muted small sc-prev">
                  vs last snapshot {fmtDate(d.previous.createdAt)}: <Trend v={Math.round((d.overallScore - d.previous.overallScore) * 10) / 10} />
                </div>
              )}
            </section>
            <section className="sc-card glass sc-hero-trend">
              <h2 className="sc-card-title"><span aria-hidden="true">📈</span> Score trend</h2>
              {hist.loading ? <Loading /> : <Sparkline points={hist.data} />}
              <div className="sc-mini-stats">
                <Stat label="Clauses mapped" value={`${d.mappings.clausesMapped}/${d.mappings.totalClauses}`} />
                <Stat label="Snapshots" value={hist.data?.length ?? 0} />
              </div>
            </section>
          </div>

          <h2 className="sc-section">Framework coverage</h2>
          <div className="sc-tiles">
            {d.frameworks.map((f) => (
              <div key={f.key} className={`sc-tile glass tone-${f.percent == null ? 'warn' : toneFor(f.percent * 1.5)}`} id={`sc-fw-${f.key}`}>
                <div className="sc-tile-head">
                  <span className="sc-tile-key">{f.key}</span>
                  <Trend v={f.trend} />
                </div>
                {f.percent == null
                  ? <div className="sc-tile-pct" title="Partial catalog: no percentage">{f.covered}<small>/{f.total}</small></div>
                  : <div className="sc-tile-pct">{Number(f.percent).toFixed(1)}<small>%</small></div>}
                <div className="sc-bar wide"><i style={{ width: `${f.percent == null ? 0 : Math.min(100, f.percent)}%` }} /></div>
                <div className="sc-tile-name" title={f.name}>{f.name}</div>
                <div className="muted small">{f.covered} / {f.total} controls{f.catalogComplete === false ? ' · partial catalog' : ''}{f.indicative ? ` · +${f.indicative} indicative` : ''}</div>
              </div>
            ))}
          </div>

          <div className="sc-grid">
            <Card title="Policy health" icon="📚" id="sc-policies">
              <div className="sc-stats">
                <Stat label="Documents" value={d.policies.documents} />
                <Stat label="Published" value={d.policies.published} tone="good" />
                <Stat label="Drafts" value={d.policies.drafts} />
                <Stat label="In review" value={d.policies.inReview} tone={d.policies.inReview ? 'warn' : ''} />
                <Stat label="Overdue review" value={d.policies.overdueReview} tone={d.policies.overdueReview ? 'bad' : 'good'} />
              </div>
              <div className="muted small">Last published: {fmtDate(d.policies.lastPublished)}</div>
            </Card>
            <Card title="Conflicts" icon="⚡" id="sc-conflicts">
              <div className="sc-stats">
                <Stat label="Open findings" value={d.conflicts.open} tone={d.conflicts.open ? 'warn' : 'good'} />
                <Stat label="Contradictions" value={d.conflicts.contradictions} tone={d.conflicts.contradictions ? 'bad' : 'good'} />
              </div>
            </Card>
            <Card title="Escalations" icon="🙋" id="sc-escalations">
              {d.escalations ? (
                <div className="sc-stats">
                  <Stat label="Open" value={d.escalations.open} tone={d.escalations.open ? 'warn' : 'good'} />
                  <Stat label="Last 30 days" value={d.escalations.last30d} />
                  <Stat label="Avg resolution" value={d.escalations.avgResolutionHours == null ? '—' : `${d.escalations.avgResolutionHours}h`} />
                </div>
              ) : <div className="muted small">Escalation details are available to administrators and department members.</div>}
            </Card>
            <Card title="Answer quality (30d)" icon="🎯" id="sc-answers">
              <div className="sc-stats">
                <Stat label="Questions" value={d.answerQuality.questions30d} />
                <Stat label="Avg confidence" value={pct(d.answerQuality.avgConfidence)} tone={toneFor((d.answerQuality.avgConfidence ?? 0) * 100)} />
                <Stat label="Supported claims" value={pct(d.answerQuality.supportedRatioAvg)} />
                <Stat label="Escalation rate" value={pct(d.answerQuality.escalationRate)} />
              </div>
            </Card>
            {d.implementation && (
              <Card title="Control implementation (separate from policy coverage)" icon="🛠" id="sc-implementation">
                <div className="sc-stats">
                  <Stat label="Tracked" value={d.implementation.tracked} />
                  <Stat label="Implemented" value={`${d.implementation.implemented} (${d.implementation.implementedPercent ?? '—'}%)`} tone={toneFor(d.implementation.implementedPercent ?? 0)} />
                  <Stat label="Operating effectively" value={`${d.implementation.operatingEffectively} (${d.implementation.effectivePercent ?? '—'}%)`} tone={toneFor(d.implementation.effectivePercent ?? 0)} />
                  <Stat label="Not applicable" value={d.implementation.notApplicable} />
                </div>
              </Card>
            )}
          </div>

          <section className="sc-card glass sc-gaps" id="sc-gaps">
            <h2 className="sc-card-title"><span aria-hidden="true">🎯</span> Top gaps by regulatory leverage</h2>
            <p className="muted small">Uncovered SCF controls ranked by how many external framework controls they crosswalk to — closing these moves the most frameworks at once.</p>
            {d.topGaps.length ? (
              <table className="sc-table">
                <thead><tr><th>#</th><th>SCF control</th><th>Title</th><th>Family</th><th>Leverage</th><th>Frameworks</th></tr></thead>
                <tbody>
                  {d.topGaps.map((g, i) => (
                    <tr key={g.ref} onClick={isAdmin ? () => openGap(g.ref) : undefined} className={isAdmin ? 'clickable' : ''} title={isAdmin ? 'Open in Compliance' : undefined}>
                      <td>{i + 1}</td>
                      <td className="mono">{g.ref}</td>
                      <td>{g.title}</td>
                      <td className="muted">{g.family}</td>
                      <td><b>{g.leverage}</b></td>
                      <td className="sc-fw-chips">{g.frameworks.map((k) => <Chip key={k} tone="slate">{k}</Chip>)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <div className="muted">No SCF gaps 🎉</div>}
          </section>
        </>
      )}

      <footer className="sc-print-footer" aria-hidden="true">
        PolicyPal Compliance Scorecard · {scopeLabel} · Score formula: 40% coverage, 20% policy freshness, 20% answer quality, 20% open risk · Confidential
      </footer>
    </div>
  );
}

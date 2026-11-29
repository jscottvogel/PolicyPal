import { useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, AsyncView, Chip, fmtDate } from '../ui';
import { useI18n } from '../../i18n';

const STATUS_TONE = { acknowledged: 'green', opened: 'indigo', pending: 'slate', overdue: 'red' };
const EX_TONE = { approved: 'green', pending: 'amber', rejected: 'red', expired: 'slate', revoked: 'slate', cancelled: 'slate' };
const who = (r) => r.displayName || r.email || r.userId;

/** Manager guide panel: in-force clauses HR tagged for people managers. */
export function ManagerGuide() {
  const { t } = useI18n();
  const s = useApi('team.guide');
  const byDoc = (rows) => rows.reduce((m, c) => { (m[c.documentTitle] ||= []).push(c); return m; }, {});
  return (
    <section className="glass panel manager-guide" aria-labelledby="manager-guide-h">
      <h2 id="manager-guide-h">📘 {t('team.guide')}</h2>
      <p className="section-help">{t('team.guideHelp')}</p>
      <AsyncView state={s} emptyTitle={t('team.noGuide')} emptyIcon="📘">
        {(rows) => Object.entries(byDoc(rows)).map(([doc, cls]) => (
          <details key={doc} className="guide-doc" open>
            <summary>{doc} <span className="muted">v{cls[0].versionLabel}</span></summary>
            {cls.map((c) => (
              <div key={c.clauseId} className="guide-clause">
                {(c.num || c.heading) && <h4>{[c.num, c.heading].filter(Boolean).join(' ')}</h4>}
                {c.text && <p>{c.text}</p>}
              </div>
            ))}
          </details>
        ))}
      </AsyncView>
    </section>
  );
}

export function TeamPage() {
  const { t } = useI18n();
  const s = useApi('team.overview');
  const [sent, setSent] = useState({});
  const [msg, setMsg] = useState(null);

  const remind = async (campaignId, userId) => {
    const k = `${campaignId}|${userId || '*'}`;
    setSent((x) => ({ ...x, [k]: 'sending' }));
    try {
      const r = await mutate('team.remind', { campaignId, ...(userId ? { userId } : {}) });
      setSent((x) => ({ ...x, [k]: 'done' }));
      setMsg({ ok: true, text: t('team.remindedN', { n: r?.sent ?? 0 }) });
    } catch (e) {
      setSent((x) => ({ ...x, [k]: undefined }));
      setMsg({ ok: false, text: e.message });
    }
  };
  const RemindBtn = ({ campaignId, userId, label }) => {
    const st = sent[`${campaignId}|${userId || '*'}`];
    return (
      <button type="button" id={`team-remind-${campaignId}-${userId || 'all'}`} className="btn btn-ghost btn-sm" disabled={!!st} onClick={() => remind(campaignId, userId)}>
        {st === 'done' ? `✓ ${t('team.reminded')}` : st === 'sending' ? '…' : `🔔 ${label}`}
      </button>
    );
  };

  return (
    <div className="page team-page">
      <PageHeader title={t('team.title')} subtitle={t('team.subtitle')} />
      {msg && <div className={`banner ${msg.ok ? 'banner-green' : 'banner-red'}`} role="status">{msg.text}</div>}
      <AsyncView state={s}>
        {(d) => !d.reports.length ? (
          <div className="glass panel empty-team">
            <h2>{t('team.noReports')}</h2>
            <p className="muted">{t('team.noReportsHelp')}</p>
          </div>
        ) : (
          <div className="team-grid">
            <section className="glass panel" aria-labelledby="team-reports-h">
              <h2 id="team-reports-h">{t('team.reports')} <span className="muted">({d.reports.length})</span></h2>
              <ul className="team-reports">
                {d.reports.map((r) => (
                  <li key={r.userId} id={`team-report-${r.userId}`}>
                    <span className="user-avatar sm" aria-hidden="true">{String(who(r))[0].toUpperCase()}</span>
                    <div><strong>{who(r)}</strong><div className="muted small">{[r.department, r.jurisdiction].filter(Boolean).join(' · ')}</div></div>
                    {r.outstandingAcks ? <Chip tone="amber">{t('team.outstanding', { n: r.outstandingAcks })}</Chip> : <Chip tone="green">{t('team.allDone')}</Chip>}
                  </li>
                ))}
              </ul>
            </section>

            <section className="glass panel" aria-labelledby="team-overdue-h">
              <h2 id="team-overdue-h">{t('team.overdue')}</h2>
              {!d.overdue.length ? <p className="muted">{t('team.noOverdue')}</p> : (
                <ul className="team-overdue">
                  {d.overdue.map((o) => (
                    <li key={`${o.campaignId}-${o.userId}`}>
                      <div><strong>{who(o)}</strong><div className="muted small">{o.campaignTitle} · {t('common.due', { date: o.dueDate })}</div></div>
                      <RemindBtn campaignId={o.campaignId} userId={o.userId} label={t('team.remind')} />
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="glass panel span-2" aria-labelledby="team-campaigns-h">
              <h2 id="team-campaigns-h">{t('team.campaigns')}</h2>
              {!d.campaigns.length ? <p className="muted">{t('team.noCampaigns')}</p> : d.campaigns.map((c) => (
                <details key={c.id} className="team-campaign" id={`team-campaign-${c.id}`}>
                  <summary>
                    <span className="completion-ring sm" style={{ '--pct': c.completion }}><span>{c.completion}%</span></span>
                    <span className="team-campaign-title"><strong>{c.title}</strong>
                      <span className="muted small">{t('team.ofAcknowledged', { a: c.acknowledged, t: c.total })}{c.dueDate ? ` · ${t('common.due', { date: c.dueDate })}` : ''}</span></span>
                    {c.overdue > 0 && <Chip tone="red">{t('team.overdueCount', { n: c.overdue })}</Chip>}
                    {c.acknowledged < c.total && <RemindBtn campaignId={c.id} label={t('team.remindAll')} />}
                  </summary>
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>{t('team.employee')}</th><th>{t('team.status')}</th><th>{t('acks.acknowledged')}</th><th /></tr></thead>
                      <tbody>
                        {c.rows.map((r) => (
                          <tr key={r.userId}>
                            <td>{who(r)}</td>
                            <td><Chip tone={STATUS_TONE[r.status]}>{t(`acks.${r.status}`)}</Chip></td>
                            <td>{fmtDate(r.acknowledgedAt)}</td>
                            <td>{r.status !== 'acknowledged' && <RemindBtn campaignId={c.id} userId={r.userId} label={t('team.remind')} />}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              ))}
            </section>

            <section className="glass panel span-2" aria-labelledby="team-ex-h">
              <h2 id="team-ex-h">{t('team.exceptions')}</h2>
              {!d.exceptions.length ? <p className="muted">{t('team.noExceptions')}</p> : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>{t('team.employee')}</th><th>{t('team.policy')}</th><th>{t('team.status')}</th><th>{t('team.risk')}</th><th>{t('team.expires')}</th><th>{t('team.requested')}</th></tr></thead>
                    <tbody>
                      {d.exceptions.map((e) => (
                        <tr key={e.id}>
                          <td>{e.requesterEmail || e.requesterId}</td><td>{e.documentTitle}</td>
                          <td><Chip tone={EX_TONE[e.status] || 'slate'}>{e.status}</Chip></td>
                          <td>{e.riskRating || '—'}</td><td>{fmtDate(e.expiresAt)}</td><td>{fmtDate(e.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </AsyncView>
      <ManagerGuide />
    </div>
  );
}

export default TeamPage;

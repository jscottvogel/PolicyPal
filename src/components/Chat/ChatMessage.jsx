import { Children, cloneElement, isValidElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useI18n } from '../../i18n';

/** Replace [n] markers inside string children with citation links. */
export function linkifyMarkers(children, msgId, onJump) {
  return Children.map(children, (child) => {
    if (typeof child === 'string') {
      const parts = child.split(/(\[\d+\])/g);
      if (parts.length === 1) return child;
      return parts.map((p, i) => {
        const m = p.match(/^\[(\d+)\]$/);
        if (!m) return p;
        const n = m[1];
        return (
          <a
            key={i}
            href={`#cite-${msgId}-${n}`}
            className="cite-marker"
            data-testid={`cite-marker-${n}`}
            onClick={(e) => {
              e.preventDefault();
              onJump?.(n);
            }}
          >
            {n}
          </a>
        );
      });
    }
    if (isValidElement(child) && child.props?.children)
      return cloneElement(child, {}, linkifyMarkers(child.props.children, msgId, onJump));
    return child;
  });
}

export function CitationCard({ c, n, msgId, highlighted }) {
  const { t } = useI18n();
  return (
    <li id={`cite-${msgId}-${n}`} className={`citation-card ${highlighted ? 'highlight' : ''}`}>
      <div className="citation-top">
        <span className="citation-n">{n}</span>
        <span className="citation-title">{c.docTitle || c.path?.split('/').pop() || t('msg.source')}</span>
        {c.viaEdge && <span className="chip chip-violet">{t('msg.via', { edge: c.viaEdge })}</span>}
      </div>
      <div className="citation-meta">
        {(c.num || c.eid) && <span className="mono">{[c.num, c.eid].filter(Boolean).join(' · ')}</span>}
        {c.heading && <span>{c.heading}</span>}
        {c.versionLabel && <span className="chip chip-slate">v{c.versionLabel}</span>}
        {c.effectiveFrom && <span className="muted">{t('msg.effective', { date: String(c.effectiveFrom).slice(0, 10) })}</span>}
      </div>
      {c.text && <p className="citation-text">{c.text.length > 320 ? c.text.slice(0, 320) + '…' : c.text}</p>}
    </li>
  );
}

export function ConfidenceBadge({ value }) {
  const { t } = useI18n();
  if (value == null || Number.isNaN(Number(value))) return null;
  const v = Number(value);
  const tone = v >= 0.75 ? 'green' : v >= 0.6 ? 'amber' : 'red';
  return (
    <span className={`confidence chip chip-${tone}`} title={t('msg.confidenceTitle')} data-testid="confidence">
      <span className="meter"><span style={{ width: `${Math.round(v * 100)}%` }} /></span>
      {t('msg.confidence', { pct: Math.round(v * 100) })}
    </span>
  );
}

export function ChatMessage({ message, isUser, citations = [], confidence, escalated, ticketId, msgId = 'm', onTalkToHR, hrState, asOf, disclaimer }) {
  const { t } = useI18n();
  const jump = (n) => {
    const el = document.getElementById(`cite-${msgId}-${n}`);
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    el?.classList.add('flash');
    setTimeout(() => el?.classList.remove('flash'), 1200);
  };
  const wrap = (Tag) =>
    function Wrapped({ children, node: _node, ...rest }) {
      return <Tag {...rest}>{linkifyMarkers(children, msgId, jump)}</Tag>;
    };
  const components = { p: wrap('p'), li: wrap('li'), td: wrap('td'), strong: wrap('strong'), em: wrap('em') };

  return (
    <article className={`chat-message ${isUser ? 'user' : 'bot'}`}>
      {!isUser && <div className="avatar" aria-hidden="true">✦</div>}
      <div className="message-content">
        {escalated && (
          <div className="banner banner-amber" role="note">
            {t('msg.escalated')}{ticketId ? <> — {t('msg.ticket')} <span className="mono">{String(ticketId).slice(0, 8)}</span></> : ''}.
          </div>
        )}
        <div className="markdown">
          {isUser ? <p>{message}</p> : <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{message || ''}</ReactMarkdown>}
        </div>
        {!isUser && (confidence != null || asOf || onTalkToHR) && (
          <div className="message-footer">
            <ConfidenceBadge value={confidence} />
            {asOf && <span className="chip chip-slate">{t('msg.asOf', { date: asOf })}</span>}
            {onTalkToHR && (
              <button type="button" id={`talk-hr-${msgId}`} className="btn btn-ghost btn-sm" onClick={onTalkToHR} disabled={!!hrState}>
                {hrState === 'sending' ? t('msg.contactingHr') : hrState ? t('msg.hrOpened', { id: String(hrState).slice(0, 8) }) : t('msg.talkToHr')}
              </button>
            )}
          </div>
        )}
        {citations?.length > 0 && (
          <section className="citations" aria-label={t('msg.sources')}>
            <h4>{t('msg.sources')}</h4>
            <ol>
              {citations.map((c, i) => (
                <CitationCard key={i} c={c} n={i + 1} msgId={msgId} />
              ))}
            </ol>
          </section>
        )}
        {!isUser && disclaimer && <p className="chat-disclaimer" data-testid="disclaimer">{disclaimer}</p>}
      </div>
    </article>
  );
}

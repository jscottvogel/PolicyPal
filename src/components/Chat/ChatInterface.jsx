import { useState, useRef, useEffect } from 'react';
import { getClient, mutate } from '../../lib/api';
import { ChatMessage } from './ChatMessage';
import { ChatInput } from './ChatInput';
import { PrivacyNotice, usePrivacyNotice } from '../HR/HrWidgets';
import { useI18n } from '../../i18n';

const SUGGESTIONS = ['chat.s0', 'chat.s1', 'chat.s2'];

export function ChatInterface() {
  const { t, lang } = useI18n();
  const [messages, setMessages] = useState([
    { id: 'welcome', welcome: true, isUser: false },
  ]);
  const [loading, setLoading] = useState(false);
  const [asOf, setAsOf] = useState('');
  const [hr, setHr] = useState({});
  const endRef = useRef(null);
  const privacy = usePrivacyNotice();

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages, loading]);

  const handleSend = async (text) => {
    const id = `u${Date.now()}`;
    setMessages((prev) => [...prev, { id, text, isUser: true }]);
    setLoading(true);
    try {
      const args = { message: text };
      if (asOf) args.asOf = asOf;
      if (lang !== 'en') args.lang = lang;
      const { data, errors } = await getClient().queries.chat(args);
      if (errors?.length) throw errors[0];
      if (data?.noticeRequired) privacy.require();
      setMessages((prev) => [
        ...prev,
        {
          id: `b${Date.now()}`,
          question: data?.rateLimited ? undefined : text,
          text: data?.answer || (data?.rateLimited ? t('chat.rateLimited') : t('chat.noResponse')),
          isUser: false,
          citations: data?.citations || [],
          confidence: data?.confidence,
          escalated: data?.escalated,
          ticketId: data?.ticketId,
          qaId: data?.qaId,
          asOf: data?.asOf || asOf || undefined,
          disclaimer: data?.noticeRequired ? undefined : data?.disclaimer,
          sensitive: data?.sensitive,
        },
      ]);
    } catch (err) {
      console.error(err);
      setMessages((prev) => [...prev, { id: `e${Date.now()}`, text: t('chat.error'), isUser: false }]);
    } finally {
      setLoading(false);
    }
  };

  const talkToHR = async (m) => {
    setHr((s) => ({ ...s, [m.id]: 'sending' }));
    try {
      const res = await mutate('escalations.create', { question: m.question, reason: 'user_request', qaId: m.qaId });
      setHr((s) => ({ ...s, [m.id]: res?.id || 'opened' }));
    } catch (e) {
      setHr((s) => ({ ...s, [m.id]: undefined }));
      alert(t('chat.hrError', { message: e.message }));
    }
  };

  return (
    <div className="chat-interface">
      <header className="page-header chat-header">
        <div>
          <h1 className="page-title">{t('chat.title')}</h1>
          <p className="page-subtitle">{t('chat.subtitle')}</p>
        </div>
        <label className="field inline" htmlFor="chat-asof">
          <span>{t('chat.asOf')}</span>
          <input id="chat-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
          {asOf && (
            <button type="button" id="chat-asof-clear" className="btn btn-ghost btn-sm" onClick={() => setAsOf('')}>
              {t('chat.today')}
            </button>
          )}
        </label>
      </header>

      <div className="messages-list" aria-live="polite">
        {messages.map((m) => (
          <ChatMessage
            key={m.id}
            msgId={m.id}
            message={m.welcome ? t('chat.welcome') : m.text}
            isUser={m.isUser}
            citations={m.citations}
            confidence={m.confidence}
            escalated={m.escalated}
            ticketId={m.ticketId}
            asOf={m.asOf}
            disclaimer={m.disclaimer}
            onTalkToHR={!m.isUser && m.question && !m.escalated ? () => talkToHR(m) : undefined}
            hrState={hr[m.id]}
          />
        ))}
        {messages.length === 1 && (
          <div className="suggestions">
            {SUGGESTIONS.map((k, i) => (
              <button key={k} id={`suggestion-${i}`} type="button" className="suggestion glass" onClick={() => handleSend(t(k))} disabled={loading}>
                {t(k)}
              </button>
            ))}
          </div>
        )}
        {loading && (
          <div className="chat-message bot">
            <div className="avatar" aria-hidden="true">✦</div>
            <div className="message-content typing"><span /><span /><span /> {t('chat.thinking')}</div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <ChatInput onSend={handleSend} disabled={loading} />
      <div className="chat-footer-links">
        <button type="button" id="chat-privacy-link" className="link-btn" onClick={privacy.show}>{t('chat.privacyLink')}</button>
        {privacy.status && <span className="muted">{t('chat.keptDays', { days: privacy.status.retentionDays })}</span>}
      </div>
      <PrivacyNotice open={privacy.open} status={privacy.status} onAccept={privacy.accept} onClose={privacy.close} accepting={privacy.accepting} />
    </div>
  );
}

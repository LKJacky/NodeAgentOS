// The timers waiting right now: refreshed on a button and once every fifteen seconds. The queue lives
// in the node and a timer fires on its own clock, not on this page's.
import { useCallback, useEffect, useState } from 'react';

import { call, readerLocale, translator } from './client.ts';
import { useLanguage } from './language.ts';
import { atText, type TimerRow } from './model.ts';

const t = translator();
const EVERY_MS = 15_000;

export function TimersCard() {
  const language = useLanguage();
  const [timers, setTimers] = useState<TimerRow[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const reply = await call<TimerRow[]>('timers');
    if (!reply.ok) {
      setError(reply.error);
      return;
    }
    setError('');
    setTimers(reply.value);
  }, []);

  useEffect(() => {
    void load();
    const every = setInterval(() => void load(), EVERY_MS);
    return () => clearInterval(every);
  }, [load]);

  const count =
    timers === null
      ? ''
      : timers.length === 0
        ? t('timers.count.none')
        : t('timers.count.waiting', { count: timers.length });

  return (
    <section className="card">
      <div className="list-head">
        <h2 style={{ margin: 0 }}>{t('timers.heading')}</h2>
        <div className="actions" style={{ margin: 0 }}>
          <span className="count">{count}</span>
          <button className="ghost" type="button" onClick={() => void load()}>
            {t('timers.refresh')}
          </button>
        </div>
      </div>
      {error === '' ? null : <div className="empty">{error}</div>}
      {timers !== null && timers.length === 0 ? (
        <div className="empty">{t('timers.empty')}</div>
      ) : null}
      {(timers ?? []).map((timer) => (
        <div className="timer" key={timer.id}>
          <div className="timer-top">
            <div className="timer-id">{timer.id}</div>
            <div className="timer-at">{atText(timer.at, language || readerLocale())}</div>
          </div>
          <div className="timer-meta">
            {`${timer.target} · ${timer.callpayload.cap} · ${JSON.stringify(
              timer.callpayload.args ?? {},
            )}`}
          </div>
          {timer.attempts > 0 ? (
            <div className="timer-meta">
              {timer.lastError
                ? `${t('timers.retried', { count: timer.attempts })} · ${timer.lastError}`
                : t('timers.retried', { count: timer.attempts })}
            </div>
          ) : null}
        </div>
      ))}
    </section>
  );
}

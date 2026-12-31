// Web Push: the browsers this tenant will be pushed to, and this browser's own subscription. The
// list is the node's (`notifications`, `remove_notification_destination`); the browser's side of it —
// the permission, the service worker, `PushManager` — belongs to the shell, because a node's page
// lives in a sandboxed frame where none of those exist. So the page asks its node
// (`browser_push`), the node asks webui, and webui's shell document asks the browser.
import { useCallback, useEffect, useState } from 'react';

import { call, errorText, translator } from './client.ts';
import { useOnLanguageChange } from './language.ts';
import type { DestinationView, NotificationsView } from './model.ts';

const t = translator();

/** What this browser itself says: cannot receive, blocked, off, or on. */
type BrowserKind = 'checking' | 'unsupported' | 'denied' | 'off' | 'on';

/** What the browser answers for one push request (see webui's browser_push). */
type PushReply = {
  supported?: boolean;
  permission?: string;
  subscribed?: boolean;
  ok?: boolean;
  error?: string;
};

function browserSentence(kind: BrowserKind): string {
  if (kind === 'unsupported') return t('notifications.unsupported');
  if (kind === 'denied') return t('notifications.denied');
  if (kind === 'on') return t('notifications.browserOn');
  return t('notifications.browserOff');
}

/** Ask this browser, through this node: the page cannot reach the browser's push APIs itself (its
 *  frame is sandboxed), so the node asks webui and webui's shell document asks the browser. */
async function askBrowser(action: 'status' | 'enable' | 'disable'): Promise<PushReply> {
  const reply = await call<PushReply>('browser_push', { action });
  if (!reply.ok) return { ok: false, error: reply.error };
  return reply.value ?? {};
}

/** What a refused request should read: the shell says which permission, else its own words. */
function refusalWhy(error: string | undefined): string {
  if (error === 'denied') return t('notifications.denied');
  if (error === 'dismissed') return t('notifications.dismissed');
  if (error === 'unsupported') return t('notifications.unsupported');
  return error === undefined || error === '' ? t('notifications.noKey') : error;
}

export function NotificationsCard() {
  const [view, setView] = useState<NotificationsView | null>(null);
  const [error, setError] = useState('');
  const [browserNote, setBrowserNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [browser, setBrowser] = useState<BrowserKind>('checking');

  const load = useCallback(async (): Promise<void> => {
    const reply = await call<NotificationsView>('notifications');
    if (!reply.ok) {
      setError(reply.error);
      return;
    }
    setError('');
    setView(reply.value);
  }, []);

  /** What this browser's own row says, and which of its buttons make sense there. */
  const paintBrowser = useCallback(async (): Promise<void> => {
    setBrowserNote('');
    const status = await askBrowser('status');
    if (status.supported !== true) {
      setBrowser('unsupported');
      return;
    }
    if (status.permission === 'denied') {
      setBrowser('denied');
      return;
    }
    setBrowser(status.subscribed === true ? 'on' : 'off');
  }, []);

  useEffect(() => {
    void load();
    void paintBrowser();
  }, [load, paintBrowser]);

  // A language change says the browser's own sentence anew, and a destination the node took since
  // shows up here too.
  useOnLanguageChange(() => {
    void load();
    void paintBrowser();
  });

  /** One button's round trip: the four buttons below share its busy flag and the note under them. */
  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setBrowserNote('');
    try {
      await task();
    } catch (caught) {
      setBrowserNote(errorText(caught));
    } finally {
      setBusy(false);
    }
  };

  /** Turn this browser's subscription on or off, then redraw what the node and the browser say. */
  const setBrowserPush = (action: 'enable' | 'disable'): Promise<void> =>
    run(async () => {
      const reply = await askBrowser(action);
      if (reply.ok !== true) throw new Error(refusalWhy(reply.error));
      await load();
      await paintBrowser();
    });

  const removeDestination = (row: DestinationView): Promise<void> =>
    run(async () => {
      const reply = await call<NotificationsView>('remove_notification_destination', {
        id: row.id,
      });
      if (!reply.ok) throw new Error(reply.error);
      setView(reply.value);
      // If the row was this browser’s, the subscription itself is still here until it unsubscribes.
      await paintBrowser();
    });

  const sendTest = (): Promise<void> =>
    run(async () => {
      const reply = await call<{ sent?: number }>('push_notification', {
        title: t('notifications.testTitle'),
        body: t('notifications.testBody'),
      });
      if (!reply.ok) throw new Error(reply.error);
      setBrowserNote(t('notifications.testSent', { count: reply.value.sent ?? 0 }));
    });

  const rows = view?.destinations ?? [];
  const count = view === null ? '' : t('notifications.count', { count: rows.length });

  return (
    <section className="card">
      <div className="list-head">
        <h2 style={{ margin: 0 }}>{t('notifications.heading')}</h2>
        <div className="actions" style={{ margin: 0 }}>
          <span className="count">{count}</span>
          <button className="ghost" type="button" onClick={() => void load()}>
            {t('notifications.refresh')}
          </button>
        </div>
      </div>

      {browser === 'checking' ? null : <p className="note">{browserSentence(browser)}</p>}
      {browser === 'off' ? (
        <div className="actions">
          <button
            className="ghost"
            type="button"
            disabled={busy}
            onClick={() => void setBrowserPush('enable')}
          >
            {t('notifications.enable')}
          </button>
          <span className="state">{browserNote}</span>
        </div>
      ) : null}
      {browser === 'on' ? (
        <div className="actions">
          <button
            className="ghost"
            type="button"
            disabled={busy}
            onClick={() => void setBrowserPush('disable')}
          >
            {t('notifications.disable')}
          </button>
          <button className="ghost" type="button" disabled={busy} onClick={() => void sendTest()}>
            {t('notifications.test')}
          </button>
          <span className="state">{browserNote}</span>
        </div>
      ) : null}
      {browser !== 'checking' && browser !== 'off' && browser !== 'on' && browserNote !== '' ? (
        <div className="actions">
          <span className="state bad">{browserNote}</span>
        </div>
      ) : null}

      {error === '' ? null : <div className="state bad">{error}</div>}
      {view !== null && rows.length === 0 ? (
        <div className="empty">{t('notifications.empty')}</div>
      ) : null}
      {rows.length === 0 ? null : (
        <div className="dest-list">
          {rows.map((row) => (
            <div className="dest" key={row.id}>
              <span title={row.id}>{row.host || row.id}</span>
              <button
                className="ghost dest-remove"
                type="button"
                disabled={busy}
                onClick={() => void removeDestination(row)}
              >
                {t('notifications.remove')}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

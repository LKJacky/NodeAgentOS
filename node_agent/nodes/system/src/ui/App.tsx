// The system page: the user's language and timezone, the timers waiting right now, and the capability
// permissions. Every word comes from the node's resource through the SDK's browser half, and every
// value from a `system.*` capability through the webui's /call proxy.
import { translator } from './client.ts';
import { useLanguage } from './language.ts';
import { NotificationsCard } from './Notifications.tsx';
import { PermissionsCard } from './Permissions.tsx';
import { SettingsCard } from './Settings.tsx';
import { TimersCard } from './Timers.tsx';

const t = translator();

export function App() {
  // A language change has to redraw the heading too, not only the cards below it.
  useLanguage();
  return (
    <main className="app">
      <h1>{t('heading')}</h1>
      <p className="sub">{t('sub')}</p>
      <SettingsCard />
      <TimersCard />
      <NotificationsCard />
      <PermissionsCard />
    </main>
  );
}

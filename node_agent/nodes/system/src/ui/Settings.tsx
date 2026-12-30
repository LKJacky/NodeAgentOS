// The user settings: language and timezone, saved with one button. The form starts from the boot the
// node wrote into the page (so the first paint already holds the stored choice) and is confirmed by
// `system.settings`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { call, readerLocale, translator } from './client.ts';
import { useLanguage } from './language.ts';
import { timezoneOptions, type ProfileView } from './model.ts';

const t = translator();

type Boot = { language?: string; timezone?: string };

type Said = { kind: 'saving' | 'saved' | 'failed'; detail?: string };

/** What the node wrote into the page before it left. */
function boot(): Boot {
  const value = (globalThis as unknown as { __SYSTEM_BOOT__?: unknown }).__SYSTEM_BOOT__;
  return value !== null && typeof value === 'object' ? (value as Boot) : {};
}

function saidText(said: Said | null): string {
  if (said === null) return '';
  if (said.kind === 'saving') return t('settings.saving');
  if (said.kind === 'saved') return t('settings.saved');
  return t('settings.failed', { error: said.detail ?? '' });
}

export function SettingsCard() {
  const language = useLanguage();
  const start = useMemo(boot, []);
  const [chosen, setChosen] = useState(start.language ?? '');
  const [zone, setZone] = useState(start.timezone ?? '');
  const [said, setSaid] = useState<Said | null>(null);
  const [saving, setSaving] = useState(false);
  const zones = useMemo(() => timezoneOptions(zone), [zone]);

  const load = useCallback(async () => {
    const reply = await call<ProfileView>('settings');
    if (!reply.ok) {
      setSaid({ kind: 'failed', detail: reply.error });
      return;
    }
    setZone(reply.value.timezone);
    // A profile nobody has chosen yet stores null: the page is drawn in the language in force then.
    setChosen(reply.value.language ?? readerLocale());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // A change made elsewhere (another tab, the agent) moves the selector too.
    setChosen(readerLocale());
  }, [language]);

  const save = async (): Promise<void> => {
    setSaving(true);
    setSaid({ kind: 'saving' });
    const reply = await call<ProfileView>('settings', {
      language: chosen.trim(),
      timezone: zone.trim(),
    });
    setSaving(false);
    setSaid(reply.ok ? { kind: 'saved' } : { kind: 'failed', detail: reply.error });
  };

  return (
    <section className="card">
      <h2>{t('settings.heading')}</h2>
      <div className="row">
        <div>
          <label htmlFor="language">{t('settings.language')}</label>
          <select id="language" value={chosen} onChange={(event) => setChosen(event.target.value)}>
            <option value="zh-CN">{t('settings.languageZh')}</option>
            <option value="en">{t('settings.languageEn')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="timezone">{t('settings.timezone')}</label>
          <select id="timezone" value={zone} onChange={(event) => setZone(event.target.value)}>
            {zones.map((one) => (
              <option key={one} value={one}>
                {one.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="actions">
        <button type="button" disabled={saving} onClick={() => void save()}>
          {t('settings.save')}
        </button>
        <span className={said?.kind === 'failed' ? 'state bad' : 'state'}>{saidText(said)}</span>
      </div>
    </section>
  );
}

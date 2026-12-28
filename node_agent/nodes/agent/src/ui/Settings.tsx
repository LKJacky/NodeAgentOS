// The settings panel: every setting the node takes, in groups — a number box with its range under
// it, a text box for the two notices, a switch as one line — and the actions at the foot. The rows
// come from `SETTING_FIELDS` in the page's pure half, so the panel and the node cannot disagree
// about which settings exist.
import { useEffect, useState } from 'react';

import { call, translator } from './client.ts';
import { SETTING_FIELDS, SETTING_SECTIONS, SUBAGENT_HIDDEN, type SettingField } from './model.ts';

const t = translator();

type Settings = Record<string, unknown>;

type Answer = {
  agent?: { name?: string; parent?: string | null };
  settings: Settings;
  defaults: Settings;
  provider?: { active?: string };
  live?: string[];
  restartRequired?: string[];
};

function valueOf(settings: Settings, field: SettingField): string | boolean {
  const value = settings[field.name];
  if (field.kind === 'switch') return value === true;
  if (typeof value === 'string') return value;
  return typeof value === 'number' ? String(value) : '';
}

export function SettingsDialog({ agent, onClose }: { agent: string; onClose: () => void }) {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [note, setNote] = useState('');
  const [noteKind, setNoteKind] = useState<'ok' | 'error' | ''>('');
  const [saving, setSaving] = useState(false);

  const adopt = (next: Answer) => {
    setAnswer(next);
    const drawn: Record<string, string | boolean> = {};
    for (const field of SETTING_FIELDS) drawn[field.name] = valueOf(next.settings, field);
    setValues(drawn);
  };

  useEffect(() => {
    void (async () => {
      const reply = await call<Answer>('settings', { action: 'get', agent });
      if (!reply.ok) {
        setNoteKind('error');
        setNote(t('settings.readFailed', { error: reply.error }));
        return;
      }
      adopt(reply.value);
    })();
  }, [agent]);

  const save = async () => {
    setSaving(true);
    setNote('');
    setNoteKind('');
    try {
      const patch: Record<string, unknown> = { action: 'update', agent };
      const sub = (answer?.agent?.parent ?? null) !== null;
      for (const field of SETTING_FIELDS) {
        // A row a sub-agent's page does not draw is not sent either: the node refuses a sub-agent
        // that names a switch it cannot have.
        if (sub && SUBAGENT_HIDDEN.includes(field.name)) continue;
        const value = values[field.name];
        if (field.kind === 'switch') {
          patch[field.name] = value === true;
          continue;
        }
        if (typeof value !== 'string') continue;
        // A box left empty names nothing: the stored value, or the deployment's, stays in force.
        if (value.trim() === '') continue;
        if (field.kind === 'text') {
          patch[field.name] = value;
          continue;
        }
        const number = Number(value);
        if (!Number.isFinite(number)) continue;
        patch[field.name] = number;
      }
      const reply = await call<Answer>('settings', patch);
      if (!reply.ok) {
        setNoteKind('error');
        setNote(t('settings.saveFailed', { error: reply.error }));
        return;
      }
      adopt(reply.value);
      setNoteKind('ok');
      setNote(t('settings.saved'));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setSaving(true);
    setNote('');
    setNoteKind('');
    try {
      const reply = await call<Answer>('settings', { action: 'update', agent, reset: true });
      if (!reply.ok) {
        setNoteKind('error');
        setNote(t('settings.saveFailed', { error: reply.error }));
        return;
      }
      adopt(reply.value);
      setNoteKind('ok');
      setNote(t('settings.resetDone'));
    } finally {
      setSaving(false);
    }
  };

  const provider = answer?.provider?.active;
  const restart = Array.isArray(answer?.restartRequired) ? answer.restartRequired : [];
  // A sub-agent never starts one of its own and has nobody to ask: its page leaves those rows out.
  const sub = (answer?.agent?.parent ?? null) !== null;

  return (
    <div className="settings" role="dialog" aria-modal="true" aria-label={t('settings.title')}>
      {/* A div and a plain button, not a form: the webui shell runs a panel in an iframe sandboxed
          without `allow-forms`, where a submit button is a click that does nothing at all. Enter in
          a number box still saves, the way it did inside a form. */}
      <div
        className="settings-card"
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          if ((event.target as HTMLElement).tagName !== 'INPUT') return;
          event.preventDefault();
          void save();
        }}
      >
        <h2>{t('settings.title')}</h2>
        <p className="settings-hint">{t('settings.hint')}</p>
        {SETTING_SECTIONS.map((section) => (
          <section className="settings-group" key={section}>
            <h3 className="settings-group-title">{t('settings.section.' + section)}</h3>
            {SETTING_FIELDS.filter((field) => field.section === section).map((field) => {
              const hidden = sub && SUBAGENT_HIDDEN.includes(field.name);
              return field.kind === 'switch' ? (
                <div className="settings-field" key={field.name} hidden={hidden}>
                  <div className="settings-check">
                    <input
                      id={'setting-' + field.name}
                      type="checkbox"
                      checked={values[field.name] === true}
                      onChange={(event) =>
                        setValues((all) => ({ ...all, [field.name]: event.target.checked }))
                      }
                    />
                    <label htmlFor={'setting-' + field.name}>{t('settings.' + field.name)}</label>
                  </div>
                  <small className="settings-hint">{t('settings.' + field.name + 'Hint')}</small>
                </div>
              ) : field.kind === 'text' ? (
                <div className="settings-row settings-row-text" key={field.name} hidden={hidden}>
                  <label htmlFor={'setting-' + field.name}>{t('settings.' + field.name)}</label>
                  <textarea
                    id={'setting-' + field.name}
                    rows={field.name === 'compressionNotice' ? 4 : 2}
                    value={typeof values[field.name] === 'string' ? String(values[field.name]) : ''}
                    onChange={(event) =>
                      setValues((all) => ({ ...all, [field.name]: event.target.value }))
                    }
                  />
                  <small>{t('settings.' + field.name + 'Hint')}</small>
                </div>
              ) : (
                <div className="settings-row" key={field.name} hidden={hidden}>
                  <label htmlFor={'setting-' + field.name}>{t('settings.' + field.name)}</label>
                  <input
                    id={'setting-' + field.name}
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    value={typeof values[field.name] === 'string' ? String(values[field.name]) : ''}
                    onChange={(event) =>
                      setValues((all) => ({ ...all, [field.name]: event.target.value }))
                    }
                  />
                  <small>{t('settings.' + field.name + 'Hint')}</small>
                </div>
              );
            })}
          </section>
        ))}
        <p className="settings-readonly">
          <span>{t('settings.provider')}</span>{' '}
          <strong>{provider === undefined || provider === '' ? '—' : provider}</strong>
        </p>
        {restart.length === 0 ? null : (
          <p className="settings-note" data-kind="ok">
            {t('settings.restartRequired')}
          </p>
        )}
        <p className="settings-note" data-kind={noteKind} role="status" aria-live="polite">
          {note}
        </p>
        <div className="settings-actions">
          <button type="button" id="settings-reset" onClick={() => void reset()} disabled={saving}>
            {t('settings.reset')}
          </button>
          <button type="button" id="settings-cancel" onClick={onClose}>
            {t('settings.close')}
          </button>
          <button type="button" className="primary" disabled={saving} onClick={() => void save()}>
            {t('settings.save')}
          </button>
        </div>
      </div>
    </div>
  );
}

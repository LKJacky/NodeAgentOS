// The settings panel, drawn the way the page always drew it: one row per number with its label and
// its hint, one line per switch, and the actions at the foot — the same `.settings` markup, because
// the sheet knows how to draw that and nothing else.
import { useEffect, useState } from 'react';

import { call, translator } from './client.ts';

const t = translator();

type Settings = Record<string, unknown>;

type Answer = {
  settings: Settings;
  defaults: Settings;
  provider?: { active?: string };
  live?: string[];
  restartRequired?: string[];
};

type Field = {
  name: string;
  kind: 'number' | 'switch';
  min?: number;
  max?: number;
  step?: number;
};

/** The numbers and the switches the page may change. The node refuses anything else; this table is
 *  what the form is drawn from, and each label and hint is a key of the node's resource. */
const FIELDS: Field[] = [
  { name: 'maxAgents', kind: 'number', min: 1, max: 64, step: 1 },
  { name: 'maxInputLengthPerTurn', kind: 'number', min: 256, max: 1_000_000, step: 1 },
  { name: 'compressionThreshold', kind: 'number', min: 0, max: 1_000_000, step: 1 },
  { name: 'compressionOverflow', kind: 'number', min: 0, max: 262_144, step: 1 },
  { name: 'compressionTokens', kind: 'number', min: 256, max: 262_144, step: 1 },
  { name: 'cacheSize', kind: 'number', min: 1, max: 10_000, step: 1 },
  { name: 'cachePageSize', kind: 'number', min: 256, max: 1_000_000, step: 1 },
  { name: 'max_steps', kind: 'number', min: 0, max: 10_000, step: 1 },
  { name: 'allowSpawn', kind: 'switch' },
  { name: 'allowAskUser', kind: 'switch' },
];

function valueOf(settings: Settings, field: Field): string | boolean {
  const value = settings[field.name];
  if (field.kind === 'switch') return value === true;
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
    for (const field of FIELDS) drawn[field.name] = valueOf(next.settings, field);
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
      for (const field of FIELDS) {
        const value = values[field.name];
        if (field.kind === 'switch') {
          patch[field.name] = value === true;
          continue;
        }
        if (typeof value !== 'string' || value.trim() === '') continue;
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
        {FIELDS.map((field) =>
          field.kind === 'switch' ? (
            <div className="settings-field" key={field.name}>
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
          ) : (
            <div className="settings-row" key={field.name}>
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
          ),
        )}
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

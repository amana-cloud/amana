import { type ReactNode, useEffect, useId, useState } from 'react';
import { useI18n } from '../i18n';
import type { VacationApi } from '../mail/source';
import type { Vacation } from '../types';
import { Switch } from './Switch';

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] w-full min-w-0 rounded-md border px-3';

/** The automatic reply of the person's own mailbox: read when the settings open, saved with its button. */
export function VacationSettings({ api }: { api: VacationApi }) {
  const { t, lang } = useI18n();
  const errorId = useId();
  const [saved, setSaved] = useState<Vacation | 'loading' | 'failed'>('loading');
  const [form, setForm] = useState<Vacation | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.get().then(
      (vacation) => {
        if (!current) {
          return;
        }
        setSaved(vacation);
        setForm(vacation);
      },
      (error) => {
        console.error(error);
        if (current) {
          setSaved('failed');
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api]);

  if (saved === 'failed') {
    return <p className="text-fg-danger m-0 text-sm">{t.vacationLoadFailed}</p>;
  }
  if (saved === 'loading' || !form) {
    return null;
  }

  const set = <K extends keyof Vacation>(key: K, value: Vacation[K]) => {
    setForm((f) => f && { ...f, [key]: value });
    setState('idle');
    setProblem(null);
  };
  const changed = JSON.stringify(form) !== JSON.stringify(saved);
  const day = (iso: string) => new Intl.DateTimeFormat(lang, { dateStyle: 'long' }).format(new Date(`${iso}T00:00`));

  const save = async () => {
    if (form.enabled && !form.text.trim()) {
      return setProblem(t.vacationNeedsText);
    }
    if (form.from && form.until && form.until < form.from) {
      return setProblem(t.vacationEndsBeforeStart);
    }
    setState('saving');
    try {
      await api.set(form);
      setSaved(form);
      setState('saved');
    } catch (error) {
      console.error(error);
      setState('failed');
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Switch
        label={t.vacationOn}
        hint={saved.enabled ? t.vacationActive(saved.until && day(saved.until)) : undefined}
        checked={form.enabled}
        onChange={(on) => set('enabled', on)}
      />
      {form.enabled && (
        <>
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Field label={t.vacationFrom}>
              <input
                type="date"
                className={FIELD}
                value={form.from ?? ''}
                onChange={(e) => set('from', e.target.value || null)}
              />
            </Field>
            <Field label={t.vacationUntil}>
              <input
                type="date"
                className={FIELD}
                value={form.until ?? ''}
                aria-invalid={problem === t.vacationEndsBeforeStart}
                onChange={(e) => set('until', e.target.value || null)}
              />
            </Field>
            <p className="text-fg-muted col-span-full m-0 text-sm">{t.vacationDatesHint}</p>
          </div>
          <Field label={t.vacationSubject}>
            <input
              className={FIELD}
              value={form.subject}
              maxLength={200}
              placeholder={t.vacationSubjectPlaceholder}
              onChange={(e) => set('subject', e.target.value)}
            />
          </Field>
          <Field label={t.vacationText}>
            <textarea
              className={`${FIELD} h-auto min-h-24 py-2`}
              value={form.text}
              maxLength={5000}
              aria-invalid={problem === t.vacationNeedsText}
              aria-describedby={problem ? errorId : undefined}
              onChange={(e) => set('text', e.target.value)}
            />
          </Field>
        </>
      )}
      <div className="flex items-center justify-end gap-3">
        {problem && (
          <span id={errorId} role="alert" className="text-fg-danger text-sm">
            {problem}
          </span>
        )}
        {state === 'saved' && (
          <span role="status" className="text-fg-muted text-sm">
            {t.vacationSaved}
          </span>
        )}
        {state === 'failed' && (
          <span role="alert" className="text-fg-danger text-sm">
            {t.vacationFailed}
          </span>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!changed || state === 'saving'}
          onClick={save}
        >
          {t.saveChanges}
        </button>
      </div>
    </div>
  );
}

/** A field under its label; `children` is the control. */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as children.
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
    </label>
  );
}

import { X } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { useI18n } from '../i18n';
import type { Colleague, Delegate } from '../types';

export const colleagueName = (c: Colleague) => [c.firstName, c.lastName].filter(Boolean).join(' ') || c.username;

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Who may open a mailbox, until when: each colleague removable, one to add. Used by an admin on a
 * person's page, and by the person in their settings. `onChange` saves the whole list.
 */
export function DelegationEditor({
  colleagues,
  delegates,
  busy,
  error,
  onChange,
}: {
  /** Whom access may be given to: everyone else of the organization. */
  colleagues: Colleague[];
  delegates: Delegate[];
  busy: boolean;
  error: string | null;
  /** Resolves to whether the list was saved. */
  onChange: (next: Delegate[]) => Promise<boolean>;
}) {
  const { t, lang } = useI18n();
  const [chosen, setChosen] = useState('');
  const [until, setUntil] = useState('');
  const id = useId();
  const nameOf = (delegateId: string) => {
    const colleague = colleagues.find((c) => c.id === delegateId);
    return colleague ? colleagueName(colleague) : delegateId;
  };
  const day = (date: string) =>
    new Date(`${date}T00:00:00`).toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric' });
  const available = colleagues.filter((c) => !delegates.some((d) => d.id === c.id));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen) {
      return;
    }
    if (await onChange([...delegates, { id: chosen, until: until || null }])) {
      setChosen('');
      setUntil('');
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {delegates.length === 0 ? (
        <p className="text-fg-muted m-0 text-sm">{t.delegationNone}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {delegates.map((delegate) => (
            <li key={delegate.id} className="flex min-h-8 items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{nameOf(delegate.id)}</span>
                <span className="text-fg-muted text-xs">
                  {delegate.until ? t.delegateUntil(day(delegate.until)) : t.delegateNoEnd}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn size-7"
                aria-label={t.delegateRemove(nameOf(delegate.id))}
                title={t.delegateRemove(nameOf(delegate.id))}
                disabled={busy}
                onClick={() => onChange(delegates.filter((d) => d.id !== delegate.id))}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {available.length > 0 && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={add}>
          <span className="flex min-w-40 flex-1 flex-col gap-1">
            <label htmlFor={`${id}-who`} className="text-sm font-medium">
              {t.delegateColleague}
            </label>
            <select
              id={`${id}-who`}
              className="border-line-emphasis bg-canvas text-fg h-[38px] rounded-md border px-2"
              value={chosen}
              onChange={(e) => setChosen(e.target.value)}
            >
              <option value="">{t.delegateChoose}</option>
              {available.map((c) => (
                <option key={c.id} value={c.id}>
                  {colleagueName(c)}
                </option>
              ))}
            </select>
          </span>
          <span className="flex flex-col gap-1">
            <label htmlFor={`${id}-until`} className="text-sm font-medium">
              {t.delegateEnd}
            </label>
            <input
              id={`${id}-until`}
              type="date"
              className="border-line-emphasis bg-canvas text-fg h-[38px] rounded-md border px-2"
              min={today()}
              value={until}
              onChange={(e) => setUntil(e.target.value)}
            />
          </span>
          <button type="submit" className="btn btn-secondary" disabled={busy || !chosen}>
            {t.delegateAdd}
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-fg-danger m-0 text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

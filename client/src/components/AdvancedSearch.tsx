import { useState } from 'react';
import { FOLDERS } from '../folders';
import { useI18n } from '../i18n';
import { formQuery, isRelativePeriod, periods, readForm, type SearchForm } from '../searchForm';
import type { Contact, Label } from '../types';
import { Modal, ModalHeader } from './Modal';

export function AdvancedSearch({
  query,
  labels,
  contacts,
  onSearch,
  onFilter,
  onClose,
}: {
  query: string;
  labels: Label[];
  contacts: Contact[];
  onSearch: (q: string) => void;
  onFilter?: (q: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [form, setForm] = useState(() => readForm(query));
  const set = <K extends keyof SearchForm>(key: K, value: SearchForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  const field = 'border-line-emphasis bg-canvas text-fg h-9 min-w-0 w-full rounded-md border px-2';
  const scopes = [
    ...FOLDERS.map((id) => [`in:${id}`, t.folders[id]]),
    ['in:anywhere', t.anywhere],
    ...labels.map((l) => [`label:${l.id}`, l.name]),
  ];
  if (form.scope && !scopes.some(([id]) => id === form.scope)) {
    scopes.push([form.scope, form.scope]);
  }
  return (
    <Modal label={t.advancedSearch} onClose={onClose}>
      <ModalHeader title={t.advancedSearch} onClose={onClose} />
      <form
        className="flex flex-col gap-3 overflow-y-auto px-6 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSearch(formQuery(form));
        }}
      >
        {(['from', 'to', 'subject', 'words', 'without'] as const).map((key) => (
          <label key={key} className="grid grid-cols-[minmax(5rem,1fr)_2fr] items-center gap-2 text-sm">
            {{ from: t.from, to: t.to, subject: t.subject, words: t.hasWords, without: t.withoutWords }[key]}
            <input
              className={field}
              data-autofocus={key === 'from' || undefined}
              list={key === 'from' || key === 'to' ? 'search-filter-contacts' : undefined}
              value={form[key]}
              onChange={(e) => set(key, e.target.value)}
            />
          </label>
        ))}
        <datalist id="search-filter-contacts">
          {contacts.map((contact) => (
            <option key={contact.email} value={contact.email}>
              {contact.name}
            </option>
          ))}
        </datalist>
        <div className="flex gap-2">
          <select
            className={field}
            aria-label={t.searchSize}
            value={form.comparison}
            onChange={(e) => set('comparison', e.target.value)}
          >
            <option value="larger">{t.largerThan}</option>
            <option value="smaller">{t.smallerThan}</option>
            {form.comparison === 'size' && <option value="size">size:</option>}
          </select>
          <input
            className={field}
            aria-label={t.searchSize}
            placeholder="5M"
            pattern="[0-9]+([.][0-9]+)?[kKmMgG]?[bB]?"
            value={form.size}
            onChange={(e) => set('size', e.target.value)}
          />
        </div>
        <div className="flex gap-2">
          <select
            className={field}
            aria-label={t.searchPeriod}
            value={form.within}
            onChange={(e) => {
              set('within', e.target.value);
              if (!form.date) {
                set('date', new Date().toISOString().slice(0, 10));
              }
            }}
          >
            <option value="">{t.anyTime}</option>
            <option value="7d">{t.lastWeek}</option>
            <option value="1m">{t.lastMonth}</option>
            <option value="1y">{t.lastYear}</option>
            <optgroup label={t.dateWithin}>
              {periods.map((n) => (
                <option key={n} value={n}>
                  {t.withinDays(n)}
                </option>
              ))}
            </optgroup>
          </select>
          {form.within && !isRelativePeriod(form.within) && (
            <input
              className={field}
              type="date"
              aria-label={t.date}
              required
              value={form.date}
              onChange={(e) => set('date', e.target.value)}
            />
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          {t.searchIn}
          <select className={field} value={form.scope} onChange={(e) => set('scope', e.target.value)}>
            <option value="">{t.allMail}</option>
            {scopes.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.attachment} onChange={(e) => set('attachment', e.target.checked)} />
          {t.filterAttachments}
        </label>
        <footer className="flex flex-wrap justify-end gap-2">
          {onFilter && (
            <button className="btn btn-secondary" type="button" onClick={() => onFilter(formQuery(form))}>
              {t.filterFromSearch}
            </button>
          )}
          <button className="btn btn-primary" type="submit">
            {t.searchPlaceholder}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

import { type FormEvent, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Calendar } from '../types';
import { CALENDAR_COLORS, colorOf } from './colors';

interface Props {
  /** The one changed; null for a new one. */
  calendar: Calendar | null;
  /** Colours other calendars use: a new one starts on another. */
  taken: string[];
  onSave: (name: string, color: string) => void;
  onClose: () => void;
}

export function CalendarDialog({ calendar, taken, onSave, onClose }: Props) {
  const { t } = useI18n();
  const title = calendar ? t.editCalendar(calendar.name) : t.newCalendar;
  const [name, setName] = useState(calendar?.name ?? '');
  const [color, setColor] = useState(() => {
    if (calendar) {
      return colorOf(calendar);
    }
    const used = new Set(taken.map((c) => c.toLowerCase()));
    return CALENDAR_COLORS.find((c) => !used.has(c)) ?? CALENDAR_COLORS[0];
  });
  // A colour set by another client stays offered.
  const colors = CALENDAR_COLORS.includes(color) ? CALENDAR_COLORS : [color, ...CALENDAR_COLORS];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) {
      onSave(name.trim(), color);
    }
  };

  return (
    <Modal label={title} onClose={onClose} className="w-[min(400px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <form className="flex flex-col gap-4 p-6" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="p-0 text-sm font-medium">{t.calendarName}</span>
          <input
            className="border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] rounded-md border px-3"
            value={name}
            maxLength={80}
            required
            data-autofocus
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
          <legend className="mb-1 w-full p-0 text-sm font-medium">{t.labelColor}</legend>
          {colors.map((c, i) => (
            <label
              key={c}
              className={cx(
                'relative size-7 cursor-pointer rounded-full',
                c === color && 'outline-2 outline-offset-2',
                'has-[input:focus-visible]:outline-(length:--outline-focus-width) has-[input:focus-visible]:outline-focus has-[input:focus-visible]:outline-offset-2',
              )}
              style={{ backgroundColor: c, outlineColor: c === color ? c : undefined }}
            >
              <input
                type="radio"
                className="pointer-events-none absolute opacity-0"
                name="calendar-color"
                aria-label={t.colorN(i + 1)}
                checked={c === color}
                onChange={() => setColor(c)}
              />
            </label>
          ))}
        </fieldset>

        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim()}>
            {calendar ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

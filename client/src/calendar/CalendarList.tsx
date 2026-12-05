import { Check, Download, Pencil, Plus, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Calendar } from '../types';
import { CalendarDialog } from './CalendarDialog';
import { colorOf } from './colors';

interface Props {
  /** Null while they load. */
  calendars: Calendar[] | null;
  failed: boolean;
  /** Null when the person cannot create one (no calendar account of their own). */
  onCreate: ((name: string, color: string) => void) | null;
  onChange: (calendar: Calendar, patch: Partial<Pick<Calendar, 'name' | 'color' | 'visible'>>) => void;
  /** An iCalendar file's events added to one of the person's calendars. */
  onImport: (calendar: Calendar, file: File) => void;
  /** A calendar's events downloaded as an iCalendar file. */
  onExport: (calendar: Calendar) => void;
}

const HEADING = 'text-sidebar-fg mt-2 mb-1 flex h-7 items-center justify-between pr-1 pl-3 text-sm font-medium';
const ACTION =
  'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active grid size-6 flex-none place-items-center rounded-sm';

type Editing = { kind: 'create' } | { kind: 'edit'; calendar: Calendar } | { kind: 'import'; file: File } | null;

/** The person's calendars, then those shared with them: each one shown or hidden with its box. */
export function CalendarList({ calendars, failed, onCreate, onChange, onImport, onExport }: Props) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<Editing>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const writable = calendars?.filter((c) => c.editable) ?? [];
  const own = calendars?.filter((c) => c.own) ?? [];
  const others = calendars?.filter((c) => !c.own) ?? [];

  const section = (title: string, list: Calendar[], create: boolean) => (
    <section aria-label={title}>
      <h2 className={HEADING}>
        {title}
        {create && onCreate && (
          <button
            type="button"
            className={ACTION}
            aria-label={t.newCalendar}
            title={t.newCalendar}
            onClick={() => setEditing({ kind: 'create' })}
          >
            <Plus size={16} />
          </button>
        )}
      </h2>
      <ul className="flex flex-col gap-0.5">
        {list.map((calendar) => (
          <li
            key={`${calendar.accountId}/${calendar.id}`}
            className="group hover:bg-sidebar-hover flex items-center rounded-md pr-1"
          >
            <label className="text-sidebar-fg-active flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-1.5 pl-3 text-sm">
              <input
                type="checkbox"
                className="peer sr-only"
                checked={calendar.visible}
                onChange={(e) => onChange(calendar, { visible: e.target.checked })}
              />
              <span
                aria-hidden="true"
                className="peer-focus-visible:outline-focus grid size-4 flex-none place-items-center rounded-[4px] border-2 text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2"
                style={{
                  borderColor: colorOf(calendar),
                  backgroundColor: calendar.visible ? colorOf(calendar) : 'transparent',
                }}
              >
                {calendar.visible && <Check size={12} strokeWidth={3} />}
              </span>
              <span className="truncate">{calendar.name}</span>
              {!calendar.own && <span className="sr-only">({calendar.owner})</span>}
            </label>
            <button
              type="button"
              className={`${ACTION} opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100`}
              aria-label={t.exportCalendar(calendar.name)}
              title={t.exportCalendar(calendar.name)}
              onClick={() => onExport(calendar)}
            >
              <Download size={14} />
            </button>
            {calendar.editable && (
              <button
                type="button"
                className={`${ACTION} opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100`}
                aria-label={t.editCalendar(calendar.name)}
                title={t.editCalendar(calendar.name)}
                onClick={() => setEditing({ kind: 'edit', calendar })}
              >
                <Pencil size={14} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {failed ? (
        <p role="alert" className="text-sidebar-fg px-3 text-sm">
          {t.calendarsUnavailable}
        </p>
      ) : (
        calendars && (
          <>
            {section(t.myCalendars, own, true)}
            {others.length > 0 && section(t.otherCalendars, others, false)}
            {writable.length > 0 && (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".ics,text/calendar"
                  className="hidden"
                  aria-label={t.importEvents}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) {
                      setEditing({ kind: 'import', file });
                    }
                  }}
                />
                <button
                  type="button"
                  className="text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active mt-3 flex h-8 items-center gap-2.5 rounded-md px-3 text-sm"
                  onClick={() => fileInput.current?.click()}
                >
                  <Upload size={14} aria-hidden="true" />
                  {t.importEvents}
                </button>
              </>
            )}
          </>
        )
      )}
      {editing?.kind === 'import' && (
        <ImportDialog
          file={editing.file}
          calendars={writable}
          onImport={(calendar) => {
            onImport(calendar, editing.file);
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
      {editing && editing.kind !== 'import' && (
        <CalendarDialog
          calendar={editing.kind === 'edit' ? editing.calendar : null}
          taken={calendars?.map((c) => c.color).filter((c): c is string => c !== null) ?? []}
          onSave={(name, color) => {
            if (editing.kind === 'edit') {
              onChange(editing.calendar, { name, color });
            } else {
              onCreate?.(name, color);
            }
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/** Which calendar an iCalendar file's events go in. */
function ImportDialog({
  file,
  calendars,
  onImport,
  onClose,
}: {
  file: File;
  calendars: Calendar[];
  onImport: (calendar: Calendar) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [key, setKey] = useState(`${calendars[0].accountId}/${calendars[0].id}`);
  const calendar = calendars.find((c) => `${c.accountId}/${c.id}` === key);
  return (
    <Modal label={t.importEvents} onClose={onClose} className="w-[min(400px,calc(100vw-32px))]">
      <ModalHeader title={t.importEvents} onClose={onClose} />
      <form
        className="flex flex-col gap-4 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (calendar) {
            onImport(calendar);
          }
        }}
      >
        <p className="text-fg-muted m-0 text-sm wrap-anywhere">{file.name}</p>
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">{t.importInto}</span>
          <select
            className="border-line-emphasis bg-canvas text-fg h-[38px] rounded-md border px-2"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          >
            {calendars.map((c) => (
              <option key={`${c.accountId}/${c.id}`} value={`${c.accountId}/${c.id}`}>
                {c.own ? c.name : `${c.name} (${c.owner})`}
              </option>
            ))}
          </select>
        </label>
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary">
            {t.importAction}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

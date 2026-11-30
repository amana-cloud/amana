import { Check, Pencil, Plus } from 'lucide-react';
import { useState } from 'react';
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
}

const HEADING = 'text-sidebar-fg mt-2 mb-1 flex h-7 items-center justify-between pr-1 pl-3 text-sm font-medium';
const ACTION =
  'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active grid size-6 flex-none place-items-center rounded-sm';

type Editing = { kind: 'create' } | { kind: 'edit'; calendar: Calendar } | null;

/** The person's calendars, then those shared with them: each one shown or hidden with its box. */
export function CalendarList({ calendars, failed, onCreate, onChange }: Props) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<Editing>(null);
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
          </>
        )
      )}
      {editing && (
        <CalendarDialog
          calendar={editing.kind === 'edit' ? editing.calendar : null}
          taken={calendars?.map((c) => c.color).filter((c): c is string => c !== null) ?? []}
          onSave={(name, color) => {
            if (editing.kind === 'edit') onChange(editing.calendar, { name, color });
            else onCreate?.(name, color);
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

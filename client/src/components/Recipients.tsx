import { ChevronDown, ChevronUp } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../i18n';
import type { Contact } from '../types';

/**
 * One-line summary of To/Cc that expands into the full list on demand,
 * so a message sent to 50 people doesn't push the body off screen.
 */
export function Recipients({
  me,
  ...props
}: {
  me: Contact;
  to: Contact[];
  cc?: Contact[];
  /** Known only in the sender's own copy. */
  bcc?: Contact[];
}) {
  const { t, summarizeContacts, displayName } = useI18n();
  // The account owner reads as "Me" rather than their stored name.
  const named = (list: Contact[] = []) => list.map((c) => ({ ...c, name: displayName(c, me) }));
  const to = named(props.to);
  const cc = named(props.cc);
  const bcc = named(props.bcc);
  const [expanded, setExpanded] = useState(false);
  const total = to.length + cc.length + bcc.length;

  if (expanded) {
    return (
      <div className="mt-1 flex flex-col items-start gap-2">
        <button
          type="button"
          className="bg-canvas-muted text-fg-muted hover:bg-hover hover:text-fg inline-flex h-[22px] flex-none items-center gap-0.5 rounded-sm border-0 px-2 text-xs font-medium"
          onClick={() => setExpanded(false)}
        >
          <ChevronUp size={14} />
          {t.hideRecipients(String(total))}
        </button>
        <Group title={t.to} contacts={to} />
        {cc.length > 0 && <Group title={t.cc} contacts={cc} />}
        {bcc.length > 0 && <Group title={t.bcc} contacts={bcc} />}
      </div>
    );
  }

  return (
    <div className="text-fg-muted flex min-w-0 items-center gap-2 text-sm">
      <span className="truncate">
        {t.field(t.to, summarizeContacts(to))}
        {cc.length > 0 && ` · ${t.field(t.cc, summarizeContacts(cc))}`}
        {bcc.length > 0 && ` · ${t.field(t.bcc, summarizeContacts(bcc))}`}
      </span>
      {total > 3 && (
        <button
          type="button"
          className="bg-canvas-muted text-fg-muted hover:bg-hover hover:text-fg inline-flex h-[22px] flex-none items-center gap-0.5 rounded-sm border-0 px-2 text-xs font-medium"
          onClick={() => setExpanded(true)}
        >
          <ChevronDown size={14} />
          {t.recipients(String(total))}
        </button>
      )}
    </div>
  );
}

function Group({ title, contacts }: { title: string; contacts: Contact[] }) {
  return (
    <div className="flex w-full flex-col gap-1">
      <span className="text-fg-muted text-xs font-semibold">
        {title} ({contacts.length})
      </span>
      <ul className="m-0 flex list-none flex-wrap gap-1 p-0">
        {contacts.map((c) => (
          <li
            key={c.email}
            className="border-line text-fg-muted rounded-full border px-2 py-px text-xs whitespace-nowrap"
            title={c.email}
          >
            {c.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

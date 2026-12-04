import type { CSSProperties } from 'react';
import { hueOf, initials } from '../format';
import type { Contact } from '../types';

export function Avatar({ contact, size = 36 }: { contact: Contact; size?: number }) {
  const style = { '--hue': hueOf(contact.email), '--size': `${size}px` } as CSSProperties;
  return (
    <span
      className="inline-grid size-(--size) flex-none place-items-center rounded-full bg-[hsl(var(--hue)_60%_92%)] font-semibold tracking-[0.02em] text-[hsl(var(--hue)_45%_30%)] text-[length:calc(var(--size)*0.36)] dark:bg-[hsl(var(--hue)_28%_24%)] dark:text-[hsl(var(--hue)_60%_80%)]"
      style={style}
      aria-hidden="true"
    >
      {contact.photo ? (
        <img className="size-full rounded-full object-cover" alt="" src={contact.photo} />
      ) : (
        initials(contact.name)
      )}
    </span>
  );
}

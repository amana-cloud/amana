import { sortOnArrival } from '../categories';
import { demoHtml, initialEmails, labels, me } from '../data';
import { previewOf, stripAccents } from '../format';
import { parseSearch } from '../search';
import type { Email, Label } from '../types';
import type { MailSource } from './source';

const withPreview = (email: Omit<Email, 'preview'> & { body: string }): Email => ({
  ...email,
  preview: previewOf(email.body),
});

/** URL-safe id from a label name ("Mes projets" → "mes-projets"), usable in `label:` searches. */
function labelId(name: string, taken: Label[]): string {
  const base =
    stripAccents(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'label';
  let id = base;
  for (let n = 2; taken.some((l) => l.id === id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * Generated data kept in memory: nothing is saved, a reload of the page starts over.
 * Pushed changes are kept, like a server would: the app reloads the list after some of them.
 * It serves the same way as the server: lists without the text, loaded on demand.
 */
export function createDemoSource(): MailSource {
  const created: Label[] = [];
  /** Every message with its whole text, like the server's store. */
  // Sorted on arrival, as the server keeps it.
  const emails = new Map(initialEmails.map((e) => [e.id, withPreview({ ...e, category: sortOnArrival(e) })]));
  return {
    kind: 'demo',
    load: async () => ({
      emails: [...emails.values()].map(({ body, ...email }) => email),
      labels: [...labels, ...created],
      me,
    }),
    push: async (changes) => {
      for (const change of changes) {
        if (change.type === 'destroy') {
          emails.delete(change.id);
          continue;
        }
        // Updates come from lists, without the text: the stored one stays.
        const body = change.email.body ?? emails.get(change.email.id)?.body ?? '';
        emails.set(change.email.id, withPreview({ ...change.email, body }));
      }
    },
    texts: async (ids) =>
      Object.fromEntries(
        ids.flatMap((id) => {
          const body = emails.get(id)?.body;
          return body === undefined ? [] : [[id, body]];
        }),
      ),
    search: async (query) => {
      const match = parseSearch(query);
      return new Set([...emails.values()].filter((e) => !match || match(e)).map((e) => e.id));
    },
    createLabel: async (name, hue) => {
      const label = { id: labelId(name, [...labels, ...created]), name, hue };
      created.push(label);
      return label;
    },
    subscribe: () => () => {},
    html: async (email) => ({ html: demoHtml(email.id) ?? '', inline: {} }),
    // Everything the panel can show, so the demo shows all of it.
    account: async () => ({
      admin: true,
      shared: ['equipe@amana.local'],
      storage: { used: Math.round(1.3 * 1024 ** 3), limit: 5 * 1024 ** 3 },
      manageUrl: null,
    }),
  };
}

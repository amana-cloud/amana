import { demoHtml, initialEmails, labels, me } from '../data';
import { stripAccents } from '../format';
import type { Label } from '../types';
import type { MailSource } from './source';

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
 */
export function createDemoSource(): MailSource {
  const created: Label[] = [];
  const emails = new Map(initialEmails.map((e) => [e.id, e]));
  return {
    kind: 'demo',
    load: async () => ({ emails: [...emails.values()], labels: [...labels, ...created], me }),
    push: async (changes) => {
      for (const change of changes) {
        if (change.type === 'destroy') emails.delete(change.id);
        else emails.set(change.email.id, change.email);
      }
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

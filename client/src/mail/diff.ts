import type { Email } from '../types';
import type { Change } from './source';

/** Same folder and labels: where the message is filed. */
export const samePlace = (a: Email, b: Email) =>
  a.folder === b.folder &&
  a.labels.length === b.labels.length &&
  a.labels.every((label, index) => label === b.labels[index]);

const sameState = (a: Email, b: Email) => samePlace(a, b) && a.read === b.read && a.starred === b.starred;

/** What changed between the last state known to the server and the local list. */
export function diff(server: Map<string, Email>, local: Email[]): Change[] {
  const changes: Change[] = [];
  const seen = new Set<string>();
  for (const email of local) {
    seen.add(email.id);
    const before = server.get(email.id);
    if (before === email) continue;
    if (!before) {
      changes.push({ type: 'create', email });
    } else if (!sameState(before, email)) {
      changes.push({ type: 'update', email, before });
    }
  }
  for (const id of server.keys()) {
    if (!seen.has(id)) changes.push({ type: 'destroy', id });
  }
  return changes;
}

/**
 * The list with these messages put back as they were: replaced where they still are, added back
 * where they were taken out. Everything else in the list is left as it is.
 */
export function restore(list: Email[], before: Email[]): Email[] {
  const previous = new Map(before.map((email) => [email.id, email]));
  const kept = list.map((email) => previous.get(email.id) ?? email);
  const present = new Set(list.map((email) => email.id));
  return [...kept, ...before.filter((email) => !present.has(email.id))];
}

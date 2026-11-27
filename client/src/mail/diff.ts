import type { Email } from '../types';
import type { Change } from './source';

const sameState = (a: Email, b: Email) =>
  a.folder === b.folder &&
  a.read === b.read &&
  a.starred === b.starred &&
  a.labels.length === b.labels.length &&
  a.labels.every((label, index) => label === b.labels[index]);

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
      changes.push({ type: 'update', email });
    }
  }
  for (const id of server.keys()) {
    if (!seen.has(id)) changes.push({ type: 'destroy', id });
  }
  return changes;
}

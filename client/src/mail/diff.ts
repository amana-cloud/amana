import type { Email } from '../types';
import type { Change } from './source';

const sameList = <T>(a: readonly T[] = [], b: readonly T[] = [], key: (item: T) => unknown = (x) => x) =>
  a.length === b.length && a.every((item, i) => key(item) === key(b[i]));

/** Messages are immutable on a mail server: a draft whose content changed is replaced. */
function sameContent(a: Email, b: Email): boolean {
  return (
    a.subject === b.subject &&
    a.body === b.body &&
    sameList(a.to, b.to, (c) => c.email) &&
    sameList(a.cc, b.cc, (c) => c.email) &&
    sameList(a.attachments, b.attachments, (f) => f.blobId ?? f.file ?? f.name)
  );
}

const sameState = (a: Email, b: Email) =>
  a.folder === b.folder && a.read === b.read && a.starred === b.starred && sameList(a.labels, b.labels);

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
    } else if (!sameContent(before, email)) {
      changes.push({ type: 'destroy', id: email.id }, { type: 'create', email });
    } else if (!sameState(before, email)) {
      changes.push({ type: 'update', email });
    }
  }
  for (const id of server.keys()) {
    if (!seen.has(id)) changes.push({ type: 'destroy', id });
  }
  return changes;
}

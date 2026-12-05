import type { Email, StorageFolder } from '../types';
import type { Change } from './source';

/** Same folder and labels: where the message is filed. */
export const samePlace = (a: Email, b: Email) =>
  a.folder === b.folder &&
  a.labels.length === b.labels.length &&
  a.labels.every((label, index) => label === b.labels[index]);

const sameState = (a: Email, b: Email) =>
  samePlace(a, b) &&
  a.read === b.read &&
  a.starred === b.starred &&
  Boolean(a.answered) === Boolean(b.answered) &&
  Boolean(a.forwarded) === Boolean(b.forwarded);

/** What changed between the last state known to the server and the local list. */
export function diff(server: Map<string, Email>, local: Email[]): Change[] {
  const changes: Change[] = [];
  const seen = new Set<string>();
  for (const email of local) {
    seen.add(email.id);
    const before = server.get(email.id);
    if (before === email) {
      continue;
    }
    if (!before) {
      changes.push({ type: 'create', email });
    } else if (!sameState(before, email)) {
      changes.push({ type: 'update', email, before });
    }
  }
  for (const id of server.keys()) {
    if (!seen.has(id)) {
      changes.push({ type: 'destroy', id });
    }
  }
  return changes;
}

/**
 * What an update changes, field by field. Only that is written: what another client changed
 * meanwhile (a star, a label, the folder) stays as it is on the server.
 */
export interface EmailPatch {
  read?: boolean;
  starred?: boolean;
  /** Replied to, forwarded: only ever set, once the answer has left. */
  answered?: boolean;
  forwarded?: boolean;
  /** Moved from one folder to another. */
  folder?: { from: StorageFolder; to: StorageFolder };
  labels?: { add: string[]; remove: string[] };
}

/** The patch that turns `before` into `after`. */
export function patchOf(before: Email, after: Email): EmailPatch {
  const patch: EmailPatch = {};
  if (before.read !== after.read) {
    patch.read = after.read;
  }
  if (before.starred !== after.starred) {
    patch.starred = after.starred;
  }
  if (Boolean(before.answered) !== Boolean(after.answered)) {
    patch.answered = Boolean(after.answered);
  }
  if (Boolean(before.forwarded) !== Boolean(after.forwarded)) {
    patch.forwarded = Boolean(after.forwarded);
  }
  if (before.folder !== after.folder) {
    patch.folder = { from: before.folder, to: after.folder };
  }
  const add = after.labels.filter((l) => !before.labels.includes(l));
  const remove = before.labels.filter((l) => !after.labels.includes(l));
  if (add.length > 0 || remove.length > 0) {
    patch.labels = { add, remove };
  }
  return patch;
}

/** A message with a patch applied: the fields it names, nothing else. */
export function applyPatch(email: Email, patch: EmailPatch): Email {
  const next = { ...email };
  if (patch.read !== undefined) {
    next.read = patch.read;
  }
  if (patch.starred !== undefined) {
    next.starred = patch.starred;
  }
  if (patch.answered !== undefined) {
    next.answered = patch.answered;
  }
  if (patch.forwarded !== undefined) {
    next.forwarded = patch.forwarded;
  }
  if (patch.folder) {
    next.folder = patch.folder.to;
  }
  if (patch.labels) {
    const { add, remove } = patch.labels;
    next.labels = [...email.labels.filter((l) => !remove.includes(l)), ...add.filter((l) => !email.labels.includes(l))];
  }
  return sameState(email, next) ? email : next;
}

/** The patch that takes back what `patch` did. */
export function invertPatch(patch: EmailPatch): EmailPatch {
  return {
    ...(patch.read !== undefined && { read: !patch.read }),
    ...(patch.starred !== undefined && { starred: !patch.starred }),
    ...(patch.answered !== undefined && { answered: !patch.answered }),
    ...(patch.forwarded !== undefined && { forwarded: !patch.forwarded }),
    ...(patch.folder && { folder: { from: patch.folder.to, to: patch.folder.from } }),
    ...(patch.labels && { labels: { add: patch.labels.remove, remove: patch.labels.add } }),
  };
}

/** A local edit of one message: as it was, and as it became (null when taken out of the list). */
export interface Edit {
  before: Email;
  after: Email | null;
}

/**
 * Takes back these edits on the list as it is now: each message gets the inverse of what was done
 * to it, so what changed since (on the server, or in another tab) stays. Messages taken out come
 * back as they were. Everything else in the list is left as it is.
 */
export function revert(list: Email[], edits: Edit[]): Email[] {
  const inverse = new Map(
    edits.flatMap(({ before, after }) => (after ? [[before.id, invertPatch(patchOf(before, after))] as const] : [])),
  );
  const present = new Set(list.map((email) => email.id));
  const reverted = list.map((email) => {
    const patch = inverse.get(email.id);
    return patch ? applyPatch(email, patch) : email;
  });
  const removed = edits.filter(({ before, after }) => after === null && !present.has(before.id));
  return [...reverted, ...removed.map(({ before }) => before)];
}

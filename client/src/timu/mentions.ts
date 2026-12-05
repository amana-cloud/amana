/** Someone a message can name with @: by their username, unique in the directory. */
export interface Mentionable {
  id: string;
  name: string;
  username: string;
}

/** An @ and a username, at the start of the text or after a space or an opening bracket. */
const MENTION = /(^|[\s([{"'«])@([\p{L}\p{N}._-]+)/gu;

/** The trailing dot of "@camille." ends the sentence, it is not part of the name. */
const trimmed = (username: string) => username.replace(/[._-]+$/, '');

/** The people a text names, each once. */
export function mentionsIn(body: string, people: Mentionable[]): string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(MENTION)) {
    const username = trimmed(match[2]).toLocaleLowerCase();
    const person = people.find((p) => p.username.toLocaleLowerCase() === username);
    if (person) {
      found.add(person.id);
    }
  }
  return [...found];
}

/** A text cut at its mentions: plain strings, and the people named in between. */
export function splitMentions(body: string, people: Mentionable[]): (string | { person: Mentionable; text: string })[] {
  const parts: (string | { person: Mentionable; text: string })[] = [];
  let last = 0;
  for (const match of body.matchAll(MENTION)) {
    const username = trimmed(match[2]);
    const person = people.find((p) => p.username.toLocaleLowerCase() === username.toLocaleLowerCase());
    if (!person) {
      continue;
    }
    const start = (match.index ?? 0) + match[1].length;
    if (start > last) {
      parts.push(body.slice(last, start));
    }
    parts.push({ person, text: `@${username}` });
    last = start + 1 + username.length;
  }
  if (last < body.length) {
    parts.push(body.slice(last));
  }
  return parts;
}

/** The @ being typed just before the caret, if any: where it starts, and the letters after it. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|[\s([{"'«])@([\p{L}\p{N}._-]*)$/u.exec(text.slice(0, caret));
  if (!match) {
    return null;
  }
  return { start: match.index + match[1].length, query: match[2] };
}

/** Case and accents ignored. */
export const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase();

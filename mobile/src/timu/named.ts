/** An @ and a name, at the start of the text or after a space or an opening bracket. */
const AT = /(^|[\s([{"'«])@([\p{L}\p{N}._-]+)/gu;

/** Who a text names with @: people by username, groups by name, everyone or those around. */
export function namedIn(
  body: string,
  people: { id: string; username: string }[],
  groups: { id: string; name: string }[],
): { people: string[]; groups: string[]; broadcast?: 'channel' | 'here' } {
  const found = {
    people: new Set<string>(),
    groups: new Set<string>(),
    broadcast: undefined as 'channel' | 'here' | undefined,
  };
  for (const match of body.matchAll(AT)) {
    // The trailing dot of "@camille." ends the sentence.
    const name = match[2].replace(/[._-]+$/, '').toLocaleLowerCase();
    if (name === 'channel' || name === 'here') {
      found.broadcast = found.broadcast === 'channel' ? 'channel' : name;
      continue;
    }
    const person = people.find((p) => p.username.toLocaleLowerCase() === name);
    if (person) {
      found.people.add(person.id);
      continue;
    }
    const group = groups.find((g) => g.name.toLocaleLowerCase() === name);
    if (group) {
      found.groups.add(group.id);
    }
  }
  return { people: [...found.people], groups: [...found.groups], broadcast: found.broadcast };
}

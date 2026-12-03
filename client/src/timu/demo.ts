import { type ChatMessage, type Conversation, PAGE_SIZE, type TimuApi } from './api';

export function createDemoChat(you: string, designer: string, engineer: string): TimuApi {
  const product: Conversation = {
    owner_subject: you,
    visibility: 'public',
    id: crypto.randomUUID(),
    name: 'produit',
    members: [you, designer, engineer],
  };
  const design: Conversation = {
    owner_subject: you,
    visibility: 'private',
    id: crypto.randomUUID(),
    name: 'design',
    members: [you, designer],
  };
  const direct: Conversation = {
    owner_subject: null,
    visibility: 'private',
    id: crypto.randomUUID(),
    name: null,
    members: [you, engineer],
  };
  const general: Conversation = {
    id: crypto.randomUUID(),
    name: 'général',
    owner_subject: engineer,
    visibility: 'public',
    members: [engineer],
  };
  const conversations = [product, design, direct, general];
  const now = Date.now();
  function sample(author: string, minutesAgo: number, body: string): ChatMessage {
    return { id: crypto.randomUUID(), author_subject: author, created_at_ms: now - minutesAgo * 60_000, body };
  }
  const messages = new Map<string, ChatMessage[]>([
    [general.id, []],
    [design.id, [sample(designer, 40, 'Je garde ici les variantes pour la revue.')]],
    [direct.id, [sample(engineer, 30, 'Tu me fais signe quand tu es disponible ?')]],
    [
      product.id,
      [
        sample(designer, 4, 'Parfait, je passe avec les deux versions de la navigation.'),
        sample(you, 12, 'Oui, on se retrouve après le point équipe.'),
        sample(engineer, 18, 'On peut regarder le parcours sur mobile ensemble ce matin ?'),
        sample(designer, 24 * 60, 'Les maquettes sont prêtes pour la revue de demain.'),
      ],
    ],
  ]);
  function page<T extends { id: string }>(items: T[], before?: string) {
    const start = before ? items.findIndex((item) => item.id === before) + 1 : 0;
    return items.slice(start, start + PAGE_SIZE);
  }
  return {
    list: async (before) =>
      page(
        conversations.filter((row) => row.members.includes(you)),
        before,
      ),
    discover: async (before) =>
      page(
        conversations.flatMap((row) =>
          row.name && row.visibility === 'public' && !row.members.includes(you) ? [{ id: row.id, name: row.name }] : [],
        ),
        before,
      ),
    joinChannel: async (id) => {
      const row = conversations.find((row) => row.id === id && row.visibility === 'public');
      if (!row) throw new Error('Unknown public channel');
      if (!row.members.includes(you)) row.members = [...row.members, you];
      return { ...row };
    },
    createChannel: async (name, visibility, members) => {
      const row = { id: crypto.randomUUID(), name, visibility, owner_subject: you, members: [you, ...members] };
      conversations.unshift(row);
      messages.set(row.id, []);
      return row;
    },
    manageChannel: async (id, visibility, members) => {
      const row = conversations.find((row) => row.id === id && row.owner_subject === you);
      if (!row) throw new Error('Unknown channel');
      if (visibility) row.visibility = visibility;
      row.members = [...new Set([...row.members, ...members])];
      return { ...row };
    },
    openDirect: async (chosen) => {
      const members = [...new Set([you, ...chosen])].sort();
      const existing = conversations.find(
        (row) => row.name === null && [...row.members].sort().join() === members.join(),
      );
      if (existing) return existing;
      const row: Conversation = {
        visibility: 'private',
        owner_subject: null,
        id: crypto.randomUUID(),
        name: null,
        members,
      };
      conversations.unshift(row);
      messages.set(row.id, []);
      return row;
    },
    history: async (id, before) => page(messages.get(id) ?? [], before),
    send: async (id, body) => {
      const history = messages.get(id);
      if (!history) throw new Error('Unknown conversation');
      const message = { id: crypto.randomUUID(), author_subject: you, created_at_ms: Date.now(), body };
      history.unshift(message);
      return message;
    },
  };
}

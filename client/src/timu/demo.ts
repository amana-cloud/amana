import { type ChatMessage, type Conversation, PAGE_SIZE, type TimuApi } from './api';

export function createDemoChat(you: string, designer: string, engineer: string): TimuApi {
  const product = { id: crypto.randomUUID(), name: 'produit', members: [you, designer, engineer] };
  const design = { id: crypto.randomUUID(), name: 'design', members: [you, designer] };
  const direct = { id: crypto.randomUUID(), name: null, members: [you, engineer] };
  const conversations: Conversation[] = [product, design, direct];
  const now = Date.now();
  function sample(author: string, minutesAgo: number, body: string): ChatMessage {
    return { id: crypto.randomUUID(), author_subject: author, created_at_ms: now - minutesAgo * 60_000, body };
  }
  const messages = new Map<string, ChatMessage[]>([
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
    list: async (before) => page(conversations, before),
    openDirect: async (member) => {
      const existing = conversations.find((row) => row.name === null && row.members.includes(member));
      if (existing) return existing;
      const row = { id: crypto.randomUUID(), name: null, members: [you, member] };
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

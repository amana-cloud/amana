import {
  type Attachment,
  type ChatMessage,
  type Conversation,
  MAX_ATTACHMENT_SIZE,
  PAGE_SIZE,
  type TimuApi,
  type TimuNotification,
  UploadError,
} from './api';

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
  /** Who each message names with @. */
  const mentions = new Map<string, string[]>();
  function sample(
    author: string,
    minutesAgo: number,
    body: string,
    named: string[] = [],
    parent: string | null = null,
  ): ChatMessage {
    const message = {
      id: crypto.randomUUID(),
      author_subject: author,
      created_at_ms: now - minutesAgo * 60_000,
      body,
      parent_id: parent,
    };
    mentions.set(message.id, named);
    return message;
  }
  /** Notifications marked read on their own, by message. */
  const readNotices = new Set<string>();
  /** When the person last read each conversation: what is newer, and not theirs, is unread. */
  const readUntil = new Map<string, number>([[product.id, now - 3 * 60_000]]);
  const unreadIn = (row: Conversation) =>
    (messages.get(row.id) ?? []).filter(
      (m) => m.author_subject !== you && m.created_at_ms > (readUntil.get(row.id) ?? 0),
    );
  const review = sample(designer, 24 * 60, 'Les maquettes sont prêtes pour la revue de demain.');
  /** The replies to a message, oldest first, by the message they answer. */
  const threads = new Map<string, ChatMessage[]>([
    [
      review.id,
      [
        sample(engineer, 23 * 60, 'Je regarde le parcours d’inscription ce soir.', [], review.id),
        sample(designer, 20, 'La version mobile est dans le même dossier.', [], review.id),
      ],
    ],
  ]);
  /** Who put which emoji on each message, in order. */
  const reactions = new Map<string, { emoji: string; subjects: string[] }[]>([
    [review.id, [{ emoji: '🎉', subjects: [engineer] }]],
  ]);
  /** The files sent in the demo, kept in the page. */
  const files = new Map<string, { attachment: Attachment; file: Blob }>();
  const withThread = (m: ChatMessage): ChatMessage => {
    const replies = threads.get(m.id) ?? [];
    return {
      ...m,
      reply_count: replies.length,
      last_reply_at_ms: replies.at(-1)?.created_at_ms ?? null,
      reactions: reactions.get(m.id) ?? [],
    };
  };
  const messages = new Map<string, ChatMessage[]>([
    [general.id, []],
    [design.id, [sample(designer, 40, 'Je garde ici les variantes pour la revue.')]],
    [direct.id, [sample(engineer, 30, 'Tu me fais signe quand tu es disponible ?')]],
    [
      product.id,
      [
        sample(designer, 2, '@moi tu peux valider la version mobile avant midi ?', [you]),
        sample(designer, 4, 'Parfait, je passe avec les deux versions de la navigation.'),
        sample(you, 12, 'Oui, on se retrouve après le point équipe.'),
        sample(engineer, 18, 'On peut regarder le parcours sur mobile ensemble ce matin ?'),
        review,
      ],
    ],
  ]);
  function page<T extends { id: string }>(items: T[], before?: string) {
    const start = before ? items.findIndex((item) => item.id === before) + 1 : 0;
    return items.slice(start, start + PAGE_SIZE);
  }
  /** Replies for the person: naming them, or in a thread they wrote in. */
  function threadNotices(): TimuNotification[] {
    return conversations
      .filter((row) => row.members.includes(you))
      .flatMap((row) =>
        (messages.get(row.id) ?? []).flatMap((root) => {
          const replies = threads.get(root.id) ?? [];
          return replies.flatMap((m, i): TimuNotification[] => {
            const before = [root, ...replies.slice(0, i)];
            const mention = !!mentions.get(m.id)?.includes(you);
            const involved = before.some((other) => other.author_subject === you);
            if (m.author_subject === you || (!mention && !involved)) return [];
            return [
              {
                id: `n-${m.id}`,
                kind: mention ? 'mention' : 'reply',
                conversation_id: row.id,
                conversation_kind: row.name ? 'channel' : 'direct',
                name: row.name,
                message_id: m.id,
                thread_id: root.id,
                author_subject: m.author_subject,
                body: m.body.slice(0, 200),
                created_at_ms: m.created_at_ms,
                read: readNotices.has(m.id),
              },
            ];
          });
        }),
      );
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
    history: async (id, before) => page(messages.get(id) ?? [], before).map(withThread),
    send: async (id, body, named = [], parent, attached = []) => {
      const history = messages.get(id);
      if (!history) throw new Error('Unknown conversation');
      const carried = attached.map((a) => files.get(a)?.attachment).filter((a) => a !== undefined);
      const message = {
        id: crypto.randomUUID(),
        author_subject: you,
        created_at_ms: Date.now(),
        body,
        attachments: carried,
      };
      mentions.set(message.id, named);
      if (parent) {
        if (!history.some((m) => m.id === parent)) throw new Error('Unknown thread');
        threads.set(parent, [...(threads.get(parent) ?? []), { ...message, parent_id: parent }]);
        return { ...message, parent_id: parent };
      }
      history.unshift(message);
      readUntil.set(id, message.created_at_ms);
      return message;
    },
    upload: async (_id, file) => {
      if (file.size > MAX_ATTACHMENT_SIZE) throw new UploadError('tooBig');
      const attachment = {
        id: crypto.randomUUID(),
        name: file.name,
        content_type: file.type || 'application/octet-stream',
        size: file.size,
      };
      files.set(attachment.id, { attachment, file });
      return attachment;
    },
    download: async (_id, attachmentId) => {
      const kept = files.get(attachmentId);
      if (!kept) throw new Error('Unknown file');
      return kept.file;
    },
    replies: async (id, root) => {
      const message = messages.get(id)?.find((m) => m.id === root);
      if (!message) throw new Error('Unknown thread');
      return [withThread(message), ...(threads.get(root) ?? []).map(withThread)];
    },
    react: async (_id, messageId, emoji, active) => {
      const list = (reactions.get(messageId) ?? []).map((r) => ({ ...r, subjects: [...r.subjects] }));
      const entry = list.find((r) => r.emoji === emoji);
      if (active && !entry) list.push({ emoji, subjects: [you] });
      else if (active && entry && !entry.subjects.includes(you)) entry.subjects.push(you);
      else if (!active && entry) entry.subjects = entry.subjects.filter((s) => s !== you);
      reactions.set(
        messageId,
        list.filter((r) => r.subjects.length),
      );
    },
    readThread: async (_id, root) => {
      for (const reply of threads.get(root) ?? []) readNotices.add(reply.id);
    },
    markRead: async (id, messageId) => {
      const message = messages.get(id)?.find((m) => m.id === messageId);
      if (!message) throw new Error('Unknown message');
      readUntil.set(id, Math.max(readUntil.get(id) ?? 0, message.created_at_ms));
    },
    unread: async () =>
      conversations
        .filter((row) => row.members.includes(you))
        .map((row) => {
          const fresh = unreadIn(row);
          return {
            conversation_id: row.id,
            unread: fresh.length,
            mentions: fresh.filter((m) => mentions.get(m.id)?.includes(you)).length,
          };
        })
        .filter((row) => row.unread > 0),
    notifications: async () =>
      conversations
        .filter((row) => row.members.includes(you))
        .flatMap((row) =>
          (messages.get(row.id) ?? []).flatMap((m): TimuNotification[] => {
            const mention = !!mentions.get(m.id)?.includes(you);
            if (m.author_subject === you || (row.name && !mention)) return [];
            return [
              {
                id: `n-${m.id}`,
                kind: mention ? 'mention' : 'direct',
                conversation_id: row.id,
                conversation_kind: row.name ? 'channel' : 'direct',
                name: row.name,
                message_id: m.id,
                thread_id: null,
                author_subject: m.author_subject,
                body: m.body.slice(0, 200),
                created_at_ms: m.created_at_ms,
                read: readNotices.has(m.id) || m.created_at_ms <= (readUntil.get(row.id) ?? 0),
              },
            ];
          }),
        )
        .concat(threadNotices())
        .sort((a, b) => b.created_at_ms - a.created_at_ms)
        .slice(0, 50),
    readNotifications: async (ids) => {
      for (const history of [...messages.values(), ...threads.values()]) {
        for (const m of history) if (!ids || ids.includes(`n-${m.id}`)) readNotices.add(m.id);
      }
    },
  };
}

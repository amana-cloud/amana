import { token } from '../stack/stack';
import type { Person } from './load';

/**
 * Timu's fixtures, made through its API (timu/README.md) as the test account and the development
 * accounts camille and hugo. Timu deletes no conversation: each test makes channels named for it
 * alone, and those it made public go private again after it, out of everyone's list to join.
 */

const TIMU = 'http://127.0.0.1:5317/timu';

/** A name no run used before: Timu keeps every conversation. */
export const unique = (name: string) =>
  `${name}-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

/** A call to Timu as a user (a POST when it has a body); its JSON answer, if any. */
export async function timu(
  username: string,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
) {
  const response = await fetch(`${TIMU}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(username)}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Timu ${path} as ${username}: ${response.status} ${await response.text()}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/** A user's id, as Timu names members. */
export async function idOf(username: string): Promise<string> {
  return ((await timu(username, '/me')) as { id: string }).id;
}

/** Whether a channel is listed to join, as its creator changes it. */
export async function setVisibility(owner: string, id: string, visibility: 'public' | 'private') {
  await timu(owner, `/conversations/${id}`, { visibility }, 'PATCH');
}

/**
 * The person's product channel, with camille and hugo: a review camille asked for, answered twice in
 * its thread and cheered by hugo, then the day's talk, the last message naming the person.
 * Their notifications are read first: only this channel's mention is new.
 */
export async function loadProduct(person: Person): Promise<{ id: string; name: string }> {
  await timu(person.username, '/notifications/read', {});
  const [camille, hugo, me] = await Promise.all([idOf('camille'), idOf('hugo'), idOf(person.username)]);
  const name = unique('produit');
  const { id } = (await timu(person.username, '/conversations', {
    kind: 'channel',
    name,
    visibility: 'private',
    members: [camille, hugo],
  })) as { id: string };
  const say = async (username: string, body: string, extra: Record<string, unknown> = {}) =>
    ((await timu(username, `/conversations/${id}/messages`, { body, ...extra })) as { id: string }).id;
  const review = await say('camille', 'Les maquettes sont prêtes pour la revue de demain.');
  await say('hugo', 'Je regarde le parcours d’inscription ce soir.', { parent_id: review });
  await say('camille', 'La version mobile est dans le même dossier.', { parent_id: review });
  await timu('hugo', `/conversations/${id}/messages/${review}/reactions`, { emoji: '🎉', active: true });
  await say('hugo', 'On peut regarder le parcours sur mobile ensemble ce matin ?');
  await say(person.username, 'Oui, on se retrouve après le point équipe.');
  await say('camille', 'Parfait, je passe avec les deux versions de la navigation.');
  await say('camille', `@${person.username} tu peux valider la version mobile avant midi ?`, { mentions: [me] });
  return { id, name };
}

/** A public channel of hugo's, the person not in it. */
export async function publicChannel(): Promise<{ id: string; name: string }> {
  const name = unique('général');
  const { id } = (await timu('hugo', '/conversations', {
    kind: 'channel',
    name,
    visibility: 'public',
    members: [],
  })) as { id: string };
  return { id, name };
}

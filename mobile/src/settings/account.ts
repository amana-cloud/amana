import { t } from '../i18n';
import { connectApi } from '../shared/api';
import type { Session } from '../shared/auth';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';

/** The person's names and thumbnail, as Amana's server keeps them (the web app's profile). */
export interface Profile {
  firstName: string;
  lastName: string;
  photo: string | null;
}

/**
 * What the settings read and change of the person's account: their profile through Amana's server,
 * their address and signature through the mail server (JMAP identities).
 */
export async function connectAccount(session: Session) {
  const api = connectApi(session, t.server);
  const jmapSession: { username: string; primaryAccounts: Record<string, string> } = await (
    await api('/jmap/session')
  ).json();
  const accountId = jmapSession.primaryAccounts[MAIL];

  async function jmap(calls: [string, Record<string, unknown>][]) {
    const { methodResponses } = await (
      await api('/jmap/', {
        method: 'POST',
        body: JSON.stringify({
          using: [CORE, MAIL, SUBMISSION],
          methodCalls: calls.map(([name, args], i) => [name, { accountId, ...args }, String(i)]),
        }),
      })
    ).json();
    return calls.map(([name], i) => {
      const [method, result] = methodResponses[i] ?? [];
      if (method !== name) {
        throw new Error(t.operationRefused(result?.type ?? name));
      }
      return result;
    });
  }

  /** The person's own identity: the one of their address. */
  async function identity() {
    const [result] = await jmap([['Identity/get', {}]]);
    const list = result.list as { id: string; email: string; textSignature?: string | null }[];
    return list.find((i) => i.email.toLowerCase() === jmapSession.username.toLowerCase()) ?? list[0];
  }

  return {
    email: jmapSession.username,
    profile: async (): Promise<Profile> => {
      const p = await (await api('/api/me/profile')).json();
      return { firstName: p.firstName ?? '', lastName: p.lastName ?? '', photo: p.photo ?? null };
    },
    saveProfile: async (profile: Profile) => {
      await api('/api/me/profile', { method: 'PUT', body: JSON.stringify(profile) });
    },
    signature: async () => (await identity())?.textSignature ?? '',
    saveSignature: async (signature: string) => {
      const own = await identity();
      if (!own) {
        throw new Error(t.noIdentity);
      }
      const [result] = await jmap([['Identity/set', { update: { [own.id]: { textSignature: signature } } }]]);
      if (result.notUpdated) {
        throw new Error(t.changeRefused);
      }
    },
  };
}

export type Account = Awaited<ReturnType<typeof connectAccount>>;

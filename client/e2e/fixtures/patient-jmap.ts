import { JMAP_URL, token } from '../stack/stack';
import type { Person } from './load';

/**
 * JMAP calls as a test account, on capabilities the stack helpers do not ask for (contacts, Sieve,
 * submission). Runs that share the stack share the mail server's limit of requests a minute from
 * one address: a session is kept a few minutes, and a request it refuses (429) is tried again.
 */

async function patiently(url: string, init: RequestInit): Promise<Response> {
  for (let tries = 0; ; tries++) {
    const response = await fetch(url, init);
    if (response.status !== 429 || tries === 30) {
      return response;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/** Sessions read lately, by username. */
const sessions = new Map<string, { authorization: string; primaryAccounts: Record<string, string>; at: number }>();

/** Calls on the person's own account for `capability`, with the core and those of `using`. */
export async function jmapAs(person: Person, capability: string, using: string[] = []) {
  let session = sessions.get(person.username);
  // Tokens last five minutes: the session is read again before.
  if (!session || Date.now() - session.at > 4 * 60_000) {
    const authorization = `Bearer ${await token(person.username)}`;
    const response = await patiently(`${JMAP_URL}/session`, { headers: { authorization } });
    if (!response.ok) {
      throw new Error(`JMAP session of ${person.username}: ${response.status}`);
    }
    const read = (await response.json()) as { primaryAccounts: Record<string, string> };
    session = { authorization, primaryAccounts: read.primaryAccounts, at: Date.now() };
    sessions.set(person.username, session);
  }
  const { authorization, primaryAccounts } = session;
  const call = async (methodCalls: unknown[]) => {
    const response = await patiently(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', capability, ...using], methodCalls }),
    });
    if (!response.ok) {
      throw new Error(`JMAP for ${person.username}: ${response.status}`);
    }
    return (await response.json()).methodResponses;
  };
  return { accountId: primaryAccounts[capability], call };
}

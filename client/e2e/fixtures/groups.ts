import { JMAP_URL, PROVIDER_URL, providerAdmin, token } from '../stack/stack';
import type { Person } from './load';

/**
 * A test account in one of the organization's groups (config/issuerd/provision.yaml), so it has that
 * group's shared mailbox to send from. It leaves after its tests.
 */

const USERS = `${PROVIDER_URL}/admin/realms/amana/users`;
const GROUPS = `${PROVIDER_URL}/admin/realms/amana/groups`;

async function membership(person: Person, group: string) {
  const headers = await providerAdmin();
  const [user] = (await (
    await fetch(`${USERS}?username=${encodeURIComponent(person.username)}&exact=true`, { headers })
  ).json()) as { id: string }[];
  const groups = (await (await fetch(`${GROUPS}?search=${group}`, { headers })).json()) as {
    id: string;
    name: string;
  }[];
  const found = groups.find((g) => g.name === group);
  if (!user || !found) {
    throw new Error(`No user ${person.username} or no group ${group}`);
  }
  return { headers, url: `${USERS}/${user.id}/groups/${found.id}` };
}

/** The accounts the person's JMAP session opens, by name; tried again while the server says too many. */
async function accountNames(person: Person): Promise<string[]> {
  const authorization = `Bearer ${await token(person.username)}`;
  for (;;) {
    const response = await fetch(`${JMAP_URL}/session`, { headers: { authorization } });
    if (response.ok) {
      const session = (await response.json()) as { accounts: Record<string, { name: string }> };
      return Object.values(session.accounts).map((a) => a.name);
    }
    if (response.status !== 429) {
      throw new Error(`JMAP session of ${person.username}: ${response.status}`);
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/** The person joins the group, and waits for the sync to open its shared mailbox to them. */
export async function joinGroup(person: Person, group: string) {
  const { headers, url } = await membership(person, group);
  const response = await fetch(url, { method: 'PUT', headers });
  if (!response.ok) {
    throw new Error(`${person.username} into ${group}: ${response.status}`);
  }
  const address = `${group}@amana.test`;
  for (let tries = 0; tries < 60; tries++) {
    if ((await accountNames(person)).some((name) => name === group || name === address)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`No ${group} mailbox for ${person.username}: is the sync service running?`);
}

export async function leaveGroup(person: Person, group: string) {
  const { headers, url } = await membership(person, group);
  await fetch(url, { method: 'DELETE', headers });
}

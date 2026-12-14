import type { AdminDnsCheck, AdminDomain } from '../types';
import type { JmapClient } from './jmapClient';
import { type AdminApi, AdminError, type AdminRefusal, ForbiddenError, type PersonalApi } from './source';

/** Refusals the backend names (`reason`). */
const REFUSALS: AdminRefusal[] = [
  'taken',
  'kept',
  'invalid',
  'primary',
  'in-use',
  'password-needed',
  'password-wrong',
  'password-unavailable',
  'too-many',
];

/** A request to Amana's backend, the answer when it is a success. */
export type Backend = (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<Response>;

export function backendOf(authFetch: JmapClient['authFetch']): Backend {
  /** Amana's backend, on the app's origin like the mail server, with the same token. */
  return async function backend(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Response> {
    const res = await authFetch(path.startsWith('/') ? `/api${path}` : `/api/admin/${path}`, {
      method,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) {
      return res;
    }
    if (res.status === 403) {
      throw new ForbiddenError();
    }
    const reply: { error?: string; reason?: string } = await res.json().catch(() => ({}));
    const detail = reply.error ?? '';
    const refusal: AdminRefusal =
      reply.reason && REFUSALS.includes(reply.reason as AdminRefusal)
        ? (reply.reason as AdminRefusal)
        : res.status === 409
          ? method === 'PATCH'
            ? 'self'
            : 'taken'
          : res.status === 422
            ? 'invalid'
            : res.status === 404
              ? 'missing'
              : res.status === 410
                ? 'gone'
                : 'failed';
    throw new AdminError(refusal, detail || `Backend ${res.status}`);
  };
}

/** The administration: people, groups, storage, domains, departures. */
export function adminApi(backend: Backend): AdminApi {
  return {
    directory: async () => (await backend('GET', 'directory')).json(),
    createUser: async (user) => void (await backend('POST', 'users', user)),
    setEnabled: async (id, enabled) => void (await backend('PATCH', `users/${encodeURIComponent(id)}`, { enabled })),
    resetPassword: async (id, password) =>
      void (await backend('POST', `users/${encodeURIComponent(id)}/password`, { password })),
    setMember: async (group, user, member) =>
      void (await backend(
        member ? 'PUT' : 'DELETE',
        `groups/${encodeURIComponent(group)}/members/${encodeURIComponent(user)}`,
      )),
    setLimit: async (id, limit) => void (await backend('PUT', `storage/${encodeURIComponent(id)}`, { limit })),
    setAliases: async (id, aliases) => void (await backend('PUT', `aliases/${encodeURIComponent(id)}`, { aliases })),
    domains: async () => ((await (await backend('GET', 'domains')).json()) as { domains: AdminDomain[] }).domains,
    checkDomain: async (id) =>
      ((await (await backend('GET', `domains/${encodeURIComponent(id)}/check`)).json()) as { records: AdminDnsCheck[] })
        .records,
    createDomain: async (name) => void (await backend('POST', 'domains', { name })),
    deleteDomain: async (id) => void (await backend('DELETE', `domains/${encodeURIComponent(id)}`)),
    planDeparture: async (id, plan) => void (await backend('PUT', `users/${encodeURIComponent(id)}/departure`, plan)),
    cancelDeparture: async (id) => void (await backend('DELETE', `users/${encodeURIComponent(id)}/departure`)),
    setDelegates: async (id, delegates) =>
      void (await backend('PUT', `users/${encodeURIComponent(id)}/delegates`, { delegates })),
    createGroup: async (name) => void (await backend('POST', 'groups', { name })),
    deleteGroup: async (id) => void (await backend('DELETE', `groups/${encodeURIComponent(id)}`)),
    settings: async () => {
      const instance = (await (await backend('GET', '/instance')).json()) as { name?: string; logoUrl?: string };
      return { name: instance.name ?? null, logoUrl: instance.logoUrl ?? null };
    },
    saveSettings: async (settings) => (await backend('PUT', 'settings', settings)).json(),
  };
}

/** The person's own profile and settings. */
export function personalApi(backend: Backend): PersonalApi {
  return {
    devices: async () => (await backend('GET', '/me/devices')).json(),
    registerDevice: async (id, name) => {
      const res = await backend('PUT', `/me/devices/${encodeURIComponent(id)}`, { name });
      return res.status === 201 ? ((await res.json()) as { secret: string }).secret : null;
    },
    cryptoIdentity: async () => (await backend('GET', '/me/crypto')).json(),
    publishDeviceKeys: async (id, secret, upload) =>
      (
        await backend('PUT', `/me/devices/${encodeURIComponent(id)}/keys`, upload, {
          'x-amana-device': `${id} ${secret}`,
        })
      ).json(),
    queryDeviceKeys: async (query) => (await backend('POST', '/me/crypto/keys/query', query)).json(),
    claimDeviceKeys: async (claim) => (await backend('POST', '/me/crypto/keys/claim', claim)).json(),
    sendToDevices: async (id, secret, type, txn, body) =>
      (
        await backend('PUT', `/me/crypto/sendToDevice/${encodeURIComponent(type)}/${encodeURIComponent(txn)}`, body, {
          'x-amana-device': `${id} ${secret}`,
        })
      ).json(),
    syncDevice: async (id, secret, since, timeout) => {
      const query = new URLSearchParams({ timeout: String(timeout), ...(since !== null && { since }) });
      return (
        await backend('GET', `/me/devices/${encodeURIComponent(id)}/sync?${query}`, undefined, {
          'x-amana-device': `${id} ${secret}`,
        })
      ).json();
    },
    uploadSigningKeys: async (body) => (await backend('POST', '/me/crypto/keys/device_signing/upload', body)).json(),
    uploadSignatures: async (body) => {
      const reply = (await (await backend('POST', '/me/crypto/keys/signatures/upload', body)).json()) as {
        failures?: Record<string, Record<string, unknown>>;
      };
      // A signature refused comes back in an answer that succeeds: it is a failure all the same.
      const refused = Object.values(reply.failures ?? {}).flatMap((keys) => Object.keys(keys));
      if (refused.length > 0) {
        throw new AdminError('invalid', `Signatures refused: ${refused.join(', ')}`);
      }
      return reply;
    },
    accountData: async (id, secret, type) => {
      try {
        const res = await backend('GET', `/me/crypto/account_data/${encodeURIComponent(type)}`, undefined, {
          'x-amana-device': `${id} ${secret}`,
        });
        return ((await res.json()) as { content: unknown }).content;
      } catch (error) {
        if (error instanceof AdminError && error.refusal === 'missing') {
          return null;
        }
        throw error;
      }
    },
    keepAccountData: async (id, secret, type, content, auth) =>
      void (await backend(
        'PUT',
        `/me/crypto/account_data/${encodeURIComponent(type)}`,
        { content, ...(auth !== undefined && { auth }) },
        {
          'x-amana-device': `${id} ${secret}`,
        },
      )),
    forgetDevice: async (id) => void (await backend('DELETE', `/me/devices/${encodeURIComponent(id)}`)),
    profile: async (id) => (await backend('GET', id ? `/profiles/${encodeURIComponent(id)}` : '/me/profile')).json(),
    saveProfile: async (profile) => void (await backend('PUT', '/me/profile', profile)),
    settings: async () => (await backend('GET', '/me')).json(),
    setDelegates: async (delegates) => void (await backend('PUT', '/me/delegates', { delegates })),
  };
}

import { adminApi, backendOf, personalApi } from '../mail/backend';
import { authorizedFetch } from '../mail/jmapClient';
import { ACCOUNT_URL, type Session } from '../mail/oauth';
import type { AccountSource } from '../mail/source';
import { createTimuApi } from '../timu/api';
import type { Contact } from '../types';

/**
 * Opens a session on an instance without mail: Amana's backend and Timu with the person's token,
 * and who they are as the directory has them (there is no mail account to name them).
 */
export async function connectAccount(auth: Session): Promise<{ source: AccountSource; me: Contact }> {
  const authFetch = authorizedFetch(auth);
  const backend = backendOf(authFetch);
  const personal = personalApi(backend);
  const self = await personal.settings();
  const username = self.username ?? '';
  const name = [self.firstName, self.lastName].filter(Boolean).join(' ') || username;
  const source: AccountSource = {
    timu: createTimuApi(authFetch),
    admin: adminApi(backend),
    personal,
    async account() {
      const info = await auth.userInfo().catch((error) => {
        console.warn('Account role unavailable', error);
        return { admin: false };
      });
      // No mailbox: none shared with them, no storage to show.
      return { admin: info.admin, shared: [], storage: null, manageUrl: ACCOUNT_URL };
    },
    signOut: auth.signOut,
  };
  return { source, me: { name, email: self.email ?? username } };
}

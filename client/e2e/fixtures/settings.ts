import type { Person } from './load';
import { jmapAs } from './patient-jmap';

/**
 * The settings a test account keeps on the mail server between tests, put back as a new account
 * has them: no signature, no filter, no automatic reply (both live in Amana's Sieve script).
 */
export async function resetSettings(person: Person) {
  const mail = await jmapAs(person, 'urn:ietf:params:jmap:submission', ['urn:ietf:params:jmap:mail']);
  const [[, identities]] = await mail.call([['Identity/get', { accountId: mail.accountId }, 'i']]);
  const signed = (identities.list as { id: string; textSignature?: string }[]).filter((i) => i.textSignature);
  if (signed.length) {
    const update = Object.fromEntries(signed.map((i) => [i.id, { textSignature: '' }]));
    await mail.call([['Identity/set', { accountId: mail.accountId, update }, 's']]);
  }
  const sieve = await jmapAs(person, 'urn:ietf:params:jmap:sieve');
  const [[, scripts]] = await sieve.call([['SieveScript/get', { accountId: sieve.accountId }, 'g']]);
  const ids = (scripts.list as { id: string }[]).map((s) => s.id);
  if (ids.length) {
    // The script that runs is deactivated first: the server destroys no active script.
    await sieve.call([['SieveScript/set', { accountId: sieve.accountId, onSuccessDeactivateScript: true }, 'o']]);
    await sieve.call([['SieveScript/set', { accountId: sieve.accountId, destroy: ids }, 'd']]);
  }
}

// Kept apart from deviceKeys so that checking for a store does not load the crypto SDK.

/** v2: the crypto user ID names the deployment's server name, no longer the page's host. */
export function deviceStoreName(subject: string, id: string) {
  return `amana.crypto.v2.${subject}.${id}`;
}

const databases = (store: string) =>
  ['::matrix-sdk-crypto', '::matrix-sdk-crypto-meta'].map((suffix) => store + suffix);

/** Undefined when the browser cannot list its databases, or has no storage for them. */
export async function hasDeviceStore(subject: string, id: string) {
  try {
    if (!indexedDB.databases) {
      return undefined;
    }
    const [store] = databases(deviceStoreName(subject, id));
    return (await indexedDB.databases()).some(({ name }) => name === store);
  } catch {
    return undefined;
  }
}

/** Without storage, there is nothing to delete. */
function deleteAll(names: string[]) {
  try {
    for (const name of names) {
      indexedDB.deleteDatabase(name);
    }
  } catch (error) {
    console.warn('Device store left in place', error);
  }
}

export function deleteDeviceStore(subject: string, id: string) {
  deleteAll(databases(deviceStoreName(subject, id)));
}

/** The store of the former crypto user ID, whose keys served no exchange. */
export function deleteLegacyDeviceStore(subject: string, id: string) {
  deleteAll(databases(`amana.crypto.${subject}.${id}`));
}

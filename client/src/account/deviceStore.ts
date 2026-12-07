// Kept apart from deviceKeys so that checking for a store does not load the crypto SDK.

export function deviceStoreName(subject: string, id: string) {
  return `amana.crypto.${subject}.${id}`;
}

const databases = (subject: string, id: string) =>
  ['::matrix-sdk-crypto', '::matrix-sdk-crypto-meta'].map((suffix) => deviceStoreName(subject, id) + suffix);

/** Undefined when the browser cannot list its databases. */
export async function hasDeviceStore(subject: string, id: string) {
  if (!indexedDB.databases) {
    return undefined;
  }
  const [store] = databases(subject, id);
  return (await indexedDB.databases()).some(({ name }) => name === store);
}

export function deleteDeviceStore(subject: string, id: string) {
  for (const name of databases(subject, id)) {
    indexedDB.deleteDatabase(name);
  }
}

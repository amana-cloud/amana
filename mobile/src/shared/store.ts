import * as SecureStore from "expo-secure-store";

/** Small secrets kept between launches, in the device's keychain (iOS) or keystore (Android). */
export const store = {
  get: (key: string) => SecureStore.getItemAsync(key),
  set: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  remove: (key: string) => SecureStore.deleteItemAsync(key),
};

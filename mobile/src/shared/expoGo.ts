import { isRunningInExpoGo } from "expo";
import Constants from "expo-constants";

export const inExpoGo = isRunningInExpoGo();

export function metroOrigin() {
  const host = Constants.expoConfig?.hostUri;
  if (!host) throw new Error("Ouvrez le projet depuis le QR code d’Expo Go.");
  const secure = Constants.experienceUrl?.startsWith("exps://");
  return `${secure ? "https" : "http"}://${host}`;
}

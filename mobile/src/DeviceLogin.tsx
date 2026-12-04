import { TokenResponse } from "expo-auth-session";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { createSession, type Session } from "./auth";
import { metroOrigin } from "./expoGo";
import { Action, errorText, s } from "./ui";

type DeviceCode = {
  user_code: string;
  device_code: string;
  verification_uri: string;
  expires_in: number;
  interval?: number;
};

export function DeviceLogin({ onSession }: { onSession: (session: Session) => void }) {
  const [code, setCode] = useState<DeviceCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function start() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setBusy(true);
    try {
      const base = metroOrigin() + "/expo-go";
      const post = (path: string, params: Record<string, string>) =>
        fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        });
      const response = await post("/device", {});
      if (!response.ok)
        throw new Error("Connexion à Amana impossible. Vérifiez le serveur de développement.");
      const device: DeviceCode = await response.json();
      if (!device.device_code || !device.verification_uri || !device.user_code || !device.expires_in) {
        throw new Error("Le serveur n’a pas fourni de code de connexion.");
      }
      if (controller.signal.aborted) return;
      setCode(device);
      let interval = (device.interval || 5) * 1000;
      const expires = Date.now() + device.expires_in * 1000;
      while (Date.now() < expires) {
        await new Promise((resolve) => setTimeout(resolve, interval));
        if (controller.signal.aborted) return;
        const token = await post("/token", {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: device.device_code,
        });
        const data = await token.json();
        if (controller.signal.aborted) return;
        if (token.ok && data.access_token) {
          onSession(
            createSession(TokenResponse.fromQueryParams(data), {
              tokenEndpoint: base + "/token",
              revocationEndpoint: base + "/revoke",
            }),
          );
          return;
        }
        if (data.error === "slow_down") interval += 5000;
        else if (data.error !== "authorization_pending") {
          throw new Error(
            data.error === "access_denied" ? "Connexion refusée." : "Code expiré ou connexion interrompue.",
          );
        }
      }
      throw new Error("Ce code a expiré. Demandez un nouveau code.");
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) {
          setCode(null);
          setBusy(false);
        }
      }
    }
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    setCode(null);
    setBusy(false);
  }
  return (
    <View style={{ gap: 12, alignSelf: "stretch" }}>
      {code ? (
        <>
          <Text style={s.text}>Sur l’ordinateur qui lance Expo, ouvre cette adresse et saisis le code.</Text>
          <Text selectable style={s.muted}>
            {code.verification_uri}
          </Text>
          <Text selectable style={s.code}>
            {code.user_code}
          </Text>
          <Text style={s.muted}>La messagerie s’ouvrira ici après ta confirmation.</Text>
        </>
      ) : (
        <Action primary icon="log-in" label="Se connecter" onPress={start} disabled={busy} />
      )}
      {busy && <Action label="Annuler" onPress={cancel} />}
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
    </View>
  );
}

import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { Image, KeyboardAvoidingView, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { prepareSignIn, type Session } from "./src/shared/auth";
import { DeviceLogin } from "./src/shared/DeviceLogin";
import { inExpoGo } from "./src/shared/expoGo";
import { Mailbox } from "./src/mail/Mailbox";
import { Action, Loading, Wordmark, errorText, s, useLoad } from "./src/shared/ui";

function BrowserLogin({ onSession }: { onSession: (session: Session) => void }) {
  const request = useLoad(prepareSignIn);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function signIn() {
    if (!request.value || busy) return;
    setBusy(true);
    setError("");
    try {
      const session = await request.value();
      if (session) onSession(session);
      else request.retry();
    } catch (e) {
      setError(errorText(e));
      request.retry();
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {request.value ? (
        <Action primary icon="log-in" label="Se connecter" onPress={signIn} disabled={busy} />
      ) : (
        <Loading {...request} />
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
    </>
  );
}

function Login({ onSession }: { onSession: (session: Session) => void }) {
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 22 }}
    >
      <View style={[s.card, { width: "100%", maxWidth: 450, alignSelf: "center" }]}>
        <View
          style={{
            height: 130,
            backgroundColor: "#bdeacf",
            overflow: "hidden",
            alignItems: "flex-end",
            justifyContent: "center",
          }}
        >
          <Image
            accessible={false}
            source={require("./public/timu-sunrise.png")}
            style={{ width: 194, height: 194 }}
          />
        </View>
        <View style={[s.content, { paddingVertical: 26 }]}>
          <Text accessibilityRole="header" style={s.title}>
            Messagerie Amana
          </Text>
          <Text style={s.muted}>Connectez-vous avec votre compte d’organisation.</Text>
          {inExpoGo ? <DeviceLogin onSession={onSession} /> : <BrowserLogin onSession={onSession} />}
        </View>
      </View>
    </ScrollView>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  function signOut() {
    void session?.close().catch(() => undefined);
    setSession(null);
  }
  return (
    <SafeAreaProvider>
      <SafeAreaView style={s.screen}>
        <StatusBar style="dark" />
        <KeyboardAvoidingView style={s.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={s.bar}>
            <Wordmark />
          </View>
          {session ? <Mailbox session={session} signOut={signOut} /> : <Login onSession={setSession} />}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

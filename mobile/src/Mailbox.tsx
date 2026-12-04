import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { BackHandler, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { connectMail, type Account, type Inbox, type Mail, type OpenMessage, type Summary } from "./mail";
import type { Session } from "./auth";
import { Action, Avatar, Icon, IconButton, Loading, errorText, s, useLoad, violet } from "./ui";

export function Mailbox({ session, signOut }: { session: Session; signOut: () => void }) {
  const load = useCallback(() => connectMail(session), [session]);
  const mail = useLoad(load);
  const [selected, setSelected] = useState<Account | null>(null);
  const [choosing, setChoosing] = useState(false);
  if (!mail.value)
    return (
      <View style={s.content}>
        <Loading {...mail} />
        {mail.error && <Action label="Se déconnecter" icon="log-out" onPress={signOut} />}
      </View>
    );
  const account = selected ?? mail.value.accounts[0];
  return (
    <>
      <AccountView key={account.id} mail={mail.value} account={account} choose={() => setChoosing(true)} />
      <Modal visible={choosing} transparent animationType="fade" onRequestClose={() => setChoosing(false)}>
        <View style={{ flex: 1, backgroundColor: "rgba(25,18,42,0.38)", justifyContent: "flex-end" }}>
          <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={() => setChoosing(false)} />
          <View
            accessibilityViewIsModal
            style={{
              backgroundColor: "#fff",
              borderTopLeftRadius: 28,
              borderTopRightRadius: 28,
              width: "100%",
              maxWidth: 620,
              maxHeight: "85%",
              alignSelf: "center",
              paddingTop: 16,
              paddingBottom: 32,
            }}
          >
            <View style={[s.between, { paddingHorizontal: 22 }]}>
              <Text accessibilityRole="header" style={[s.title, { fontSize: 24 }]}>
                Mes boîtes
              </Text>
              <IconButton label="Fermer" icon="x" onPress={() => setChoosing(false)} />
            </View>
            <ScrollView contentContainerStyle={{ padding: 14, gap: 6 }}>
              {mail.value.accounts.map((a) => (
                <Pressable
                  key={a.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${a.personal ? "Boîte personnelle" : "Boîte partagée"}, ${a.email}`}
                  accessibilityState={{ selected: account.id === a.id }}
                  style={({ pressed }) => [
                    s.inline,
                    {
                      padding: 14,
                      borderRadius: 16,
                      backgroundColor: a.id === account.id ? "#f2eefb" : "#fff",
                    },
                    pressed && s.pressed,
                  ]}
                  onPress={() => {
                    setSelected(a);
                    setChoosing(false);
                  }}
                >
                  <Icon name={a.personal ? "user" : "users"} color={violet} />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={s.muted}>{a.personal ? "Boîte personnelle" : "Boîte partagée"}</Text>
                    <Text style={s.bold}>{a.email}</Text>
                  </View>
                  {a.id === account.id && <Icon name="check" color={violet} />}
                </Pressable>
              ))}
              <View style={{ marginTop: 6, paddingTop: 12, borderTopWidth: 1, borderColor: "#eeebf1" }}>
                <Action label="Se déconnecter" icon="log-out" onPress={signOut} />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

function AccountView({ mail, account, choose }: { mail: Mail; account: Account; choose: () => void }) {
  const load = useCallback(async () => {
    const inbox = await mail.open(account);
    return { inbox, page: await inbox.page() };
  }, [mail, account]);
  const state = useLoad(load);
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setId(null);
      return true;
    });
    return () => sub.remove();
  }, [id]);
  if (id && state.value) return <MessageView inbox={state.value.inbox} id={id} back={() => setId(null)} />;
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 32 }}>
      <View style={s.masthead}>
        <View style={s.between}>
          <Text accessibilityRole="header" style={[s.title, { flexShrink: 1 }]}>
            Boîte de réception
          </Text>
          <IconButton label="Actualiser" icon="refresh-cw" onPress={state.retry} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Changer de boîte, ${account.email}`}
          onPress={choose}
          style={({ pressed }) => [s.chip, pressed && s.pressed]}
        >
          <Icon name={account.personal ? "user" : "users"} size={16} color={violet} />
          <Text numberOfLines={1} style={s.chipText}>
            {account.email}
          </Text>
          <Icon name="chevron-down" size={16} color={violet} />
        </Pressable>
      </View>
      {state.value ? (
        <MessageList initial={state.value.page} inbox={state.value.inbox} select={setId} />
      ) : (
        <Loading {...state} />
      )}
    </ScrollView>
  );
}

const monthFormat = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric" });
const dateFormat = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short" });
const timeFormat = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
function dateLabel(date: Date, today: Date, yesterday: Date) {
  if (date.toDateString() === today.toDateString())
    return { group: "Aujourd’hui", stamp: timeFormat.format(date) };
  if (date.toDateString() === yesterday.toDateString())
    return { group: "Hier", stamp: timeFormat.format(date) };
  const month = monthFormat.format(date);
  return { group: month[0].toUpperCase() + month.slice(1), stamp: dateFormat.format(date) };
}

function MessageList({
  initial,
  inbox,
  select,
}: {
  initial: Awaited<ReturnType<Inbox["page"]>>;
  inbox: Inbox;
  select: (id: string) => void;
}) {
  const [page, setPage] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function more() {
    setBusy(true);
    setError("");
    try {
      const next = await inbox.page(page.next);
      const rows = new Map<string, Summary>(page.list.map((m) => [m.id, m]));
      next.list.forEach((m) => rows.set(m.id, m));
      setPage({ ...next, list: [...rows.values()] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (!page.list.length)
    return (
      <View style={[s.content, { alignItems: "center", paddingVertical: 60 }]}>
        <Icon name="inbox" size={32} color={violet} />
        <Text style={s.muted}>Aucun message dans cette boîte.</Text>
      </View>
    );
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  let group = "";
  return (
    <>
      {page.list.map((m) => {
        const date = dateLabel(new Date(m.receivedAt), today, yesterday);
        const showGroup = group !== date.group;
        group = date.group;
        const sender = m.from?.[0];
        const unread = !m.keywords?.$seen;
        return (
          <Fragment key={m.id}>
            {showGroup && (
              <Text accessibilityRole="header" style={s.section}>
                {group}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              onPress={() => select(m.id)}
              style={({ pressed }) => [s.entry, pressed && s.pressed]}
            >
              <Avatar name={sender?.name} address={sender?.email} />
              <View style={s.entryBody}>
                <View style={s.between}>
                  <Text numberOfLines={1} style={[s.sender, unread && { fontWeight: "700" }]}>
                    {sender?.name || sender?.email || "Expéditeur inconnu"}
                  </Text>
                  <View style={s.inline}>
                    {unread && <View accessibilityLabel="Non lu" style={s.dot} />}
                    <Text style={s.time}>{date.stamp}</Text>
                  </View>
                </View>
                <Text style={[s.subject, unread && { fontWeight: "600" }]} numberOfLines={1}>
                  {m.subject || "(Sans objet)"}
                </Text>
                {!!m.preview && (
                  <Text style={s.snippet} numberOfLines={1}>
                    {m.preview}
                  </Text>
                )}
              </View>
            </Pressable>
          </Fragment>
        );
      })}
      {!!error && <Text style={[s.error, { padding: 16 }]}>{error}</Text>}
      {page.more && (
        <View style={s.content}>
          <Action label="Messages précédents" onPress={more} disabled={busy} />
        </View>
      )}
    </>
  );
}

function MessageView({ inbox, id, back }: { inbox: Inbox; id: string; back: () => void }) {
  const load = useCallback(() => inbox.read(id), [inbox, id]);
  const state = useLoad(load);
  const m = state.value;
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 30 }}>
      <View style={s.masthead}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Boîte de réception"
          onPress={back}
          style={[s.inline, { alignSelf: "flex-start", minHeight: 44 }]}
        >
          <Icon name="arrow-left" size={18} color={violet} />
          <Text style={s.actionText}>Boîte de réception</Text>
        </Pressable>
        {m && (
          <Text accessibilityRole="header" style={[s.title, { fontSize: 27, lineHeight: 34 }]}>
            {m.subject || "(Sans objet)"}
          </Text>
        )}
        <Text style={s.muted}>{inbox.account.email}</Text>
      </View>
      {m ? (
        <View style={s.content}>
          <View
            style={[
              s.inline,
              { alignItems: "flex-start", paddingBottom: 16, borderBottomWidth: 1, borderColor: "#eeebf1" },
            ]}
          >
            <Avatar name={m.from?.[0]?.name} address={m.from?.[0]?.email} />
            <View style={{ flex: 1, gap: 3 }}>
              <Text selectable style={s.bold}>
                {m.from?.map((a) => a.name || a.email).join(", ")}
              </Text>
              {m.from?.some((a) => a.name && a.name !== a.email) && (
                <Text selectable style={s.muted}>
                  {m.from.map((a) => a.email).join(", ")}
                </Text>
              )}
              <Text style={s.time}>{new Date(m.receivedAt).toLocaleString("fr-FR")}</Text>
            </View>
          </View>
          <Text selectable style={[s.text, { paddingVertical: 8 }]}>
            {m.body || "(Message sans texte)"}
          </Text>
          {inbox.sender && m.recipients.length ? (
            <Reply inbox={inbox} message={m} />
          ) : (
            <Text style={s.muted}>Réponse indisponible pour ce message.</Text>
          )}
        </View>
      ) : (
        <Loading {...state} />
      )}
    </ScrollView>
  );
}

function Reply({ inbox, message }: { inbox: Inbox; message: OpenMessage }) {
  const [body, setBody] = useState("");
  const [phase, setPhase] = useState<"editing" | "sending" | "sent" | "unconfirmed">("editing");
  const [error, setError] = useState("");
  const sending = useRef(false);
  async function send() {
    if (!body.trim() || sending.current) return;
    sending.current = true;
    setPhase("sending");
    setError("");
    let draft: string | undefined;
    try {
      draft = await inbox.saveReply(message, body);
      await inbox.submit(draft);
      setPhase("sent");
    } catch (e) {
      // A lost submission response can still mean delivery. Never automatically resubmit.
      setPhase(draft ? "unconfirmed" : "editing");
      setError(errorText(e));
    } finally {
      sending.current = false;
    }
  }
  return (
    <View style={s.reply}>
      <View style={s.inline}>
        <Icon name="corner-up-left" color={violet} />
        <Text accessibilityRole="header" style={s.bold}>
          Répondre
        </Text>
      </View>
      <Text style={s.text}>De : {inbox.sender}</Text>
      <Text style={s.muted}>À : {message.recipients.map((a) => a.email).join(", ")}</Text>
      {phase === "sent" ? (
        <Text accessibilityRole="alert" style={s.text}>
          Réponse envoyée.
        </Text>
      ) : (
        <>
          <TextInput
            accessibilityLabel="Votre réponse"
            multiline
            editable={phase === "editing"}
            value={body}
            onChangeText={setBody}
            placeholder="Votre réponse"
            style={s.input}
          />
          {!!error && (
            <Text accessibilityRole="alert" style={s.error}>
              {error}
            </Text>
          )}
          {phase === "unconfirmed" ? (
            <Text style={s.muted}>
              Vérifiez les messages envoyés et les brouillons dans le webmail avant de réessayer.
            </Text>
          ) : (
            <Action
              icon="send"
              primary
              label={phase === "sending" ? "Envoi…" : "Envoyer la réponse"}
              onPress={send}
              disabled={!body.trim() || phase !== "editing"}
            />
          )}
        </>
      )}
    </View>
  );
}

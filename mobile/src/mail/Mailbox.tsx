import { Fragment, useCallback, useEffect, useState } from "react";
import {
  BackHandler,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { Session } from "../shared/auth";
import { Composer } from "./Composer";
import { emptyOutgoing, forwardDraft, replyDraft, type ComposeKind, type Outgoing } from "./compose";
import { connectMail, type Account, type Folder, type Inbox, type Mail, type Page, type Summary } from "./mail";
import { MessageView, type MessageActions } from "./Message";
import {
  Action,
  Avatar,
  Icon,
  IconButton,
  Loading,
  Toast,
  errorText,
  s,
  useLoad,
  violet,
  type IconName,
  type Notice,
} from "../shared/ui";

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

const fullDate = (iso: string) =>
  new Date(iso).toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "short" });
const labels = { date: fullDate };

type Screen =
  | { kind: "list" }
  | { kind: "message"; id: string }
  | { kind: "compose"; compose: ComposeKind; initial: Outgoing; draftId: string | null; from: string | null };

function AccountView({ mail, account, choose }: { mail: Mail; account: Account; choose: () => void }) {
  const load = useCallback(() => mail.open(account), [mail, account]);
  const state = useLoad(load);
  if (!state.value)
    return (
      <ScrollView>
        <Masthead title="Boîte de réception" account={account} choose={choose} refresh={state.retry} />
        <Loading {...state} />
      </ScrollView>
    );
  return <AccountScreen inbox={state.value} choose={choose} />;
}

function Masthead({
  title,
  account,
  choose,
  refresh,
  children,
}: {
  title: string;
  account: Account;
  choose: () => void;
  refresh: () => void;
  children?: React.ReactNode;
}) {
  return (
    <View style={s.masthead}>
      <View style={s.between}>
        <Text accessibilityRole="header" style={[s.title, { flexShrink: 1 }]}>
          {title}
        </Text>
        <IconButton label="Actualiser" icon="refresh-cw" onPress={refresh} />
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
      {children}
    </View>
  );
}

/** The messages of a folder (matching a search), a page at a time, with local changes applied. */
function useList(inbox: Inbox, folderId: string, search: string) {
  const key = folderId + "\n" + search;
  const [state, setState] = useState<{ key: string; page: Page } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    setBusy(true);
    inbox
      .page(folderId, search)
      .then(
        (page) => active && setState({ key, page }),
        (e) => active && setError(errorText(e)),
      )
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [inbox, folderId, search, key, attempt]);
  const page = state?.key === key ? state.page : null;
  const edit = (change: (list: Summary[]) => Summary[]) =>
    setState((st) => st && { ...st, page: { ...st.page, list: change(st.page.list) } });
  return {
    page,
    error,
    busy,
    refresh: () => setAttempt((n) => n + 1),
    async more() {
      if (!page || busy) return;
      setBusy(true);
      setError("");
      try {
        const next = await inbox.page(folderId, search, page.next);
        setState((st) => {
          if (!st || st.key !== key) return st;
          const rows = new Map(st.page.list.map((m) => [m.id, m]));
          next.list.forEach((m) => rows.set(m.id, m));
          return { key, page: { ...next, list: [...rows.values()] } };
        });
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    keyword(id: string, keyword: string, on: boolean) {
      edit((list) =>
        list.map((m) => (m.id === id ? { ...m, keywords: { ...m.keywords, [keyword]: on } } : m)),
      );
    },
    /** Takes a row out, and returns how to put it back where it was. */
    remove(id: string) {
      let removed: { row: Summary; index: number } | null = null;
      edit((list) => {
        const index = list.findIndex((m) => m.id === id);
        if (index < 0) return list;
        removed = { row: list[index], index };
        return list.filter((m) => m.id !== id);
      });
      return () =>
        edit((list) => {
          if (!removed || list.some((m) => m.id === id)) return list;
          const copy = [...list];
          copy.splice(removed.index, 0, removed.row);
          return copy;
        });
    },
  };
}

function AccountScreen({ inbox, choose }: { inbox: Inbox; choose: () => void }) {
  const [folder, setFolder] = useState<Folder>(inbox.folders[0]);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const list = useList(inbox, folder.id, search);
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const [notice, setNotice] = useState<Notice | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);

  useEffect(() => {
    if (screen.kind !== "message") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setScreen({ kind: "list" });
      return true;
    });
    return () => sub.remove();
  }, [screen.kind]);

  function compose(kind: ComposeKind, initial: Outgoing, from: string | null, draftId: string | null = null) {
    setScreen({ kind: "compose", compose: kind, initial, draftId, from });
  }

  async function select(m: Summary) {
    if (folder.role === "drafts" && inbox.sender) {
      try {
        const d = await inbox.read(m.id);
        compose(
          "draft",
          {
            ...emptyOutgoing,
            to: d.to ?? [],
            cc: d.cc ?? [],
            bcc: d.bcc ?? [],
            subject: d.subject,
            body: d.body,
            attachments: d.attachments,
            inReplyTo: d.inReplyTo,
            references: d.references,
          },
          null,
          d.id,
        );
      } catch (e) {
        setNotice({ text: errorText(e) });
      }
      return;
    }
    setScreen({ kind: "message", id: m.id });
    if (!m.keywords.$seen) {
      list.keyword(m.id, "$seen", true);
      inbox.mark([m.id], "$seen", true).catch(() => list.keyword(m.id, "$seen", false));
    }
  }

  const actions: MessageActions = {
    reply: (m, all) => compose(all ? "replyAll" : "reply", replyDraft(m, inbox.sender!, all, labels), m.id),
    forward: (m) => compose("forward", forwardDraft(m, m.attachments, labels), m.id),
    write: (draft) => (inbox.sender ? compose("new", draft, null) : setNotice({ text: "Cette boîte ne peut pas envoyer de messages." })),
    async mark(m, keyword, on) {
      await inbox.mark([m.id], keyword, on);
      list.keyword(m.id, keyword, on);
    },
    move(m, to) {
      const restore = list.remove(m.id);
      setScreen({ kind: "list" });
      const done = to ? inbox.move(m.id, folder.id, to.id) : inbox.destroy(m.id);
      done.then(
        () =>
          setNotice({
            text: !to ? "Message supprimé." : to.role === "trash" ? "Message mis à la corbeille." : `Message déplacé dans ${to.name}.`,
            undo: to
              ? () => {
                  restore();
                  inbox.move(m.id, to.id, folder.id).catch((e) => setNotice({ text: errorText(e) }));
                }
              : undefined,
          }),
        (e) => {
          restore();
          setNotice({ text: errorText(e) });
        },
      );
    },
  };

  if (screen.kind === "compose")
    return (
      <View style={{ flex: 1 }}>
        <Composer
          inbox={inbox}
          kind={screen.compose}
          initial={screen.initial}
          draftId={screen.draftId}
          close={() => {
            if (folder.role === "drafts") list.refresh();
            setScreen(screen.from ? { kind: "message", id: screen.from } : { kind: "list" });
          }}
          saved={() => {
            if (folder.role === "drafts") list.refresh();
            setNotice({ text: "Brouillon enregistré." });
            setScreen(screen.from ? { kind: "message", id: screen.from } : { kind: "list" });
          }}
          sent={(o) => {
            if (o.answering) list.keyword(o.answering.id, o.answering.keyword, true);
            if (folder.role === "drafts" || folder.role === "sent") list.refresh();
            setNotice({ text: "Message envoyé." });
            setScreen(screen.from ? { kind: "message", id: screen.from } : { kind: "list" });
          }}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );

  if (screen.kind === "message")
    return (
      <View style={{ flex: 1 }}>
        <MessageView
          key={screen.id}
          inbox={inbox}
          id={screen.id}
          folder={folder}
          back={() => setScreen({ kind: "list" })}
          actions={actions}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );

  const title = folder.role === "inbox" ? "Boîte de réception" : folder.name;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 110 }}
        refreshControl={
          <RefreshControl refreshing={list.busy && !!list.page} onRefresh={list.refresh} tintColor={violet} />
        }
      >
        <Masthead title={title} account={inbox.account} choose={choose} refresh={list.refresh}>
          <View style={s.search}>
            <Icon name="search" size={18} color="#736b84" />
            <TextInput
              accessibilityLabel="Rechercher"
              placeholder={`Rechercher dans ${folder.name}`}
              placeholderTextColor="#8a8497"
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={() => setSearch(query)}
              returnKeyType="search"
              autoCorrect={false}
              style={[s.fieldInput, { minHeight: 44 }]}
            />
            {!!(query || search) && (
              <IconButton
                label="Effacer la recherche"
                icon="x"
                onPress={() => {
                  setQuery("");
                  setSearch("");
                }}
              />
            )}
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {inbox.folders.map((f) => {
              const active = f.id === folder.id;
              return (
                <Pressable
                  key={f.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setFolder(f)}
                  style={({ pressed }) => [s.tab, active && s.tabActive, pressed && s.pressed]}
                >
                  <Icon name={folderIcons[f.role]} size={15} color={active ? "#fff" : violet} />
                  <Text style={[s.chipText, active && s.white]}>{f.name}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </Masthead>
        {list.page ? (
          <MessageList
            page={list.page}
            folder={folder}
            search={search}
            select={select}
            more={list.more}
            busy={list.busy}
            error={list.error}
          />
        ) : (
          <Loading error={list.error} retry={list.refresh} />
        )}
      </ScrollView>
      {inbox.sender && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Nouveau message"
          onPress={() => compose("new", emptyOutgoing, null)}
          style={({ pressed }) => [s.fab, pressed && s.pressed]}
        >
          <Icon name="edit-3" color="#fff" />
          <Text style={[s.actionText, s.white]}>Écrire</Text>
        </Pressable>
      )}
      <Toast notice={notice} dismiss={dismiss} />
    </View>
  );
}

const folderIcons: Record<Folder["role"], IconName> = {
  inbox: "inbox",
  drafts: "file-text",
  sent: "send",
  archive: "archive",
  junk: "alert-octagon",
  trash: "trash-2",
};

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
  page,
  folder,
  search,
  select,
  more,
  busy,
  error,
}: {
  page: Page;
  folder: Folder;
  search: string;
  select: (m: Summary) => void;
  more: () => void;
  busy: boolean;
  error: string;
}) {
  if (!page.list.length)
    return (
      <View style={[s.content, { alignItems: "center", paddingVertical: 60 }]}>
        <Icon name={search ? "search" : folderIcons[folder.role]} size={32} color={violet} />
        <Text style={s.muted}>
          {search ? `Aucun message ne correspond à « ${search} ».` : "Aucun message dans ce dossier."}
        </Text>
      </View>
    );
  const outgoing = folder.role === "sent" || folder.role === "drafts";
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
        const person = outgoing ? m.to?.[0] : m.from?.[0];
        const who = outgoing
          ? "À : " + (m.to?.map((a) => a.name || a.email).join(", ") || "(aucun destinataire)")
          : person?.name || person?.email || "Expéditeur inconnu";
        const unread = !outgoing && !m.keywords.$seen;
        return (
          <Fragment key={m.id}>
            {showGroup && (
              <Text accessibilityRole="header" style={s.section}>
                {group}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              onPress={() => select(m)}
              style={({ pressed }) => [s.entry, pressed && s.pressed]}
            >
              <Avatar name={person?.name} address={person?.email} />
              <View style={s.entryBody}>
                <View style={s.between}>
                  <Text numberOfLines={1} style={[s.sender, unread && { fontWeight: "700" }]}>
                    {who}
                  </Text>
                  <View style={s.inline}>
                    {m.keywords.$answered && <Icon name="corner-up-left" size={13} color="#716a80" />}
                    {m.keywords.$forwarded && <Icon name="corner-up-right" size={13} color="#716a80" />}
                    {m.hasAttachment && <Icon name="paperclip" size={13} color="#716a80" />}
                    {m.keywords.$flagged && <Icon name="star" size={13} color="#c27a00" />}
                    {unread && <View accessibilityLabel="Non lu" style={s.dot} />}
                    <Text style={s.time}>{date.stamp}</Text>
                  </View>
                </View>
                <Text style={[s.subject, unread && { fontWeight: "600" }]} numberOfLines={1}>
                  {folder.role === "drafts" && <Text style={{ color: "#a32d43" }}>Brouillon · </Text>}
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

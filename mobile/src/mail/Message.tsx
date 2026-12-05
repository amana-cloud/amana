import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { addressText, formatSize, parseMailto, splitQuote, type Address, type Attachment, type Outgoing } from "./compose";
import { HtmlFrame } from "./HtmlFrame";
import { prepareHtml } from "./html";
import type { Folder, Inbox, OpenMessage } from "./mail";
import { Action, Avatar, Icon, IconButton, Loading, errorText, s, useLoad, violet } from "../shared/ui";

export type MessageActions = {
  reply: (m: OpenMessage, all: boolean) => void;
  forward: (m: OpenMessage) => void;
  /** Moves the message to the folder with that role, or destroys it when there is none. */
  move: (m: OpenMessage, to: Folder | null) => void;
  mark: (m: OpenMessage, keyword: string, on: boolean) => Promise<void>;
  /** Opens the composer on a new message (a mailto: link of the message). */
  write: (draft: Outgoing) => void;
};

export function MessageView({
  inbox,
  id,
  folder,
  back,
  actions,
}: {
  inbox: Inbox;
  id: string;
  folder: Folder;
  back: () => void;
  actions: MessageActions;
}) {
  const load = useCallback(() => inbox.read(id), [inbox, id]);
  const state = useLoad(load);
  const [flagged, setFlagged] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const m = state.value;
  const archive = inbox.folders.find((f) => f.role === "archive");
  const trash = inbox.folders.find((f) => f.role === "trash");
  const inbound = inbox.folders.find((f) => f.role === "inbox")!;
  const isFlagged = flagged ?? !!m?.keywords.$flagged;
  const canReply = !!inbox.sender;
  const recipients = m ? [...(m.to ?? []), ...(m.cc ?? [])].length : 0;

  async function toggleFlag() {
    if (!m) return;
    setFlagged(!isFlagged);
    try {
      await actions.mark(m, "$flagged", !isFlagged);
    } catch (e) {
      setFlagged(isFlagged);
      setError(errorText(e));
    }
  }

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }}>
      <View style={[s.masthead, { paddingTop: 6 }]}>
        <View style={s.between}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={folder.name}
            onPress={back}
            style={[s.inline, { minHeight: 44, flexShrink: 1 }]}
          >
            <Icon name="arrow-left" size={18} color={violet} />
            <Text numberOfLines={1} style={s.actionText}>
              {folder.name}
            </Text>
          </Pressable>
          {m && (
            <View style={[s.inline, { gap: 0 }]}>
              <IconButton
                label={isFlagged ? "Retirer le suivi" : "Suivre"}
                icon="star"
                color={isFlagged ? "#c27a00" : undefined}
                active={isFlagged}
                onPress={toggleFlag}
              />
              <IconButton
                label="Marquer comme non lu"
                icon="mail"
                onPress={() => {
                  actions.mark(m, "$seen", false).then(back, (e) => setError(errorText(e)));
                }}
              />
              {folder.role === "archive" || folder.role === "trash" || folder.role === "junk" ? (
                <IconButton label="Remettre dans la réception" icon="inbox" onPress={() => actions.move(m, inbound)} />
              ) : (
                archive && <IconButton label="Archiver" icon="archive" onPress={() => actions.move(m, archive)} />
              )}
              <IconButton
                label={folder.role === "trash" || !trash ? "Supprimer définitivement" : "Supprimer"}
                icon="trash-2"
                onPress={() => (folder.role === "trash" || !trash ? setConfirmDelete(true) : actions.move(m, trash))}
              />
            </View>
          )}
        </View>
        {m && (
          <Text selectable accessibilityRole="header" style={[s.title, { fontSize: 25, lineHeight: 32 }]}>
            {m.subject || "(Sans objet)"}
          </Text>
        )}
      </View>
      {confirmDelete && m && (
        <View style={[s.reply, { marginHorizontal: 22 }]}>
          <Text style={s.bold}>Supprimer définitivement ce message ?</Text>
          <View style={[s.inline, { flexWrap: "wrap" }]}>
            <Action danger icon="trash-2" label="Supprimer définitivement" onPress={() => actions.move(m, null)} />
            <Action label="Annuler" onPress={() => setConfirmDelete(false)} />
          </View>
        </View>
      )}
      {!!error && <Text style={[s.error, { paddingHorizontal: 22, paddingTop: 12 }]}>{error}</Text>}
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
                {m.from?.map((a) => a.name || a.email).join(", ") || "Expéditeur inconnu"}
              </Text>
              {m.from?.some((a) => a.name && a.name !== a.email) && (
                <Text selectable style={s.muted}>
                  {m.from.map((a) => a.email).join(", ")}
                </Text>
              )}
              <People label="À" list={m.to} />
              <People label="Cc" list={m.cc} />
              <People label="Cci" list={m.bcc} />
              <Text style={s.time}>
                {new Date(m.receivedAt).toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "short" })}
              </Text>
            </View>
          </View>
          {m.html !== null ? (
            <HtmlBody
              inbox={inbox}
              message={m}
              untrusted={m.unverified || folder.role === "junk"}
              write={actions.write}
              fallback={<PlainBody body={m.body} />}
            />
          ) : (
            <PlainBody body={m.body} />
          )}
          {m.attachments.length > 0 && <Attachments inbox={inbox} list={m.attachments} />}
          {canReply ? (
            <View style={[s.inline, { flexWrap: "wrap", marginTop: 8 }]}>
              <Action primary icon="corner-up-left" label="Répondre" onPress={() => actions.reply(m, false)} />
              {recipients > 1 && (
                <Action icon="corner-up-left" label="Répondre à tous" onPress={() => actions.reply(m, true)} />
              )}
              <Action icon="corner-up-right" label="Transférer" onPress={() => actions.forward(m)} />
            </View>
          ) : (
            <Text style={s.muted}>Cette boîte ne peut pas envoyer de messages.</Text>
          )}
        </View>
      ) : (
        <Loading {...state} />
      )}
    </ScrollView>
  );
}

function QuoteToggle({ shown, toggle }: { shown: boolean; toggle: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: shown }}
      onPress={toggle}
      style={({ pressed }) => [s.inline, { alignSelf: "flex-start", minHeight: 40 }, pressed && s.pressed]}
    >
      <Icon name={shown ? "chevron-up" : "more-horizontal"} size={18} color={violet} />
      <Text style={s.actionText}>{shown ? "Masquer le texte cité" : "Afficher le texte cité"}</Text>
    </Pressable>
  );
}

function PlainBody({ body }: { body: string }) {
  const [shown, setShown] = useState(false);
  const { main, quote } = splitQuote(body);
  return (
    <>
      <Text selectable style={[s.text, { paddingVertical: 4 }]}>
        {main || "(Message sans texte)"}
      </Text>
      {quote && <QuoteToggle shown={shown} toggle={() => setShown((v) => !v)} />}
      {quote && shown && (
        <Text selectable style={[s.muted, s.quote]}>
          {quote}
        </Text>
      )}
    </>
  );
}

/** Remote images fetched at once: enough to be quick, few enough to spare the server. */
const PARALLEL = 6;

/**
 * The HTML version of a message, sanitized (html.ts) in a frame that opens nothing itself. Remote
 * images wait for the reader; a message not to trust (spam, forged sender) keeps them hidden and
 * its links closed.
 */
function HtmlBody({
  inbox,
  message,
  untrusted,
  write,
  fallback,
}: {
  inbox: Inbox;
  message: OpenMessage;
  untrusted: boolean;
  write: (draft: Outgoing) => void;
  fallback: ReactNode;
}) {
  const [inline, setInline] = useState<Record<string, string> | null>(message.inline.length ? null : {});
  const [images, setImages] = useState<Record<string, string> | null>(null);
  const [fetching, setFetching] = useState(false);
  const [showQuote, setShowQuote] = useState(false);
  const [notice, setNotice] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!message.inline.length) return;
    inbox.inlineImages(message.inline).then((loaded) => mounted.current && setInline(loaded));
  }, [inbox, message]);

  const prepared = useMemo(() => {
    if (!inline || message.html === null) return null;
    try {
      return prepareHtml(message.html, { remoteImages: images !== null, images: images ?? undefined, inline, showQuote });
    } catch {
      return undefined;
    }
  }, [message.html, inline, images, showQuote]);

  async function showImages() {
    if (!prepared) return;
    setFetching(true);
    const loaded: Record<string, string> = {};
    const queue = [...prepared.remoteImages];
    const worker = async () => {
      for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
        const image = await inbox.image(url).catch(() => null);
        if (image) loaded[url] = image;
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (mounted.current) {
      setImages(loaded);
      setFetching(false);
    }
  }

  function open(href: string) {
    if (untrusted) return setNotice("Les liens de ce message sont désactivés : son expéditeur n’est pas fiable.");
    if (/^mailto:/i.test(href)) return write(parseMailto(href));
    Linking.openURL(href).catch(() => setNotice("Impossible d’ouvrir ce lien."));
  }

  if (prepared === undefined) return <>{fallback}</>;
  if (!prepared) return <ActivityIndicator accessibilityLabel="Chargement du message" color={violet} style={{ padding: 24 }} />;
  return (
    <View style={{ gap: 10 }}>
      {message.unverified && (
        <View accessibilityRole="alert" style={[s.inline, s.warning]}>
          <Icon name="alert-triangle" size={16} color="#a32d43" />
          <Text style={[s.error, { flex: 1 }]}>
            L’adresse de l’expéditeur n’a pas pu être vérifiée : ce message peut être une usurpation.
          </Text>
        </View>
      )}
      {prepared.blockedImages > 0 && images === null && !untrusted && (
        <View style={[s.inline, s.attachment, { paddingRight: 6 }]}>
          <Icon name="image" size={16} color="#736b84" />
          <Text style={[s.muted, { flex: 1 }]}>Images masquées pour protéger votre vie privée.</Text>
          <Action label={fetching ? "Chargement…" : "Afficher"} onPress={showImages} disabled={fetching} />
        </View>
      )}
      <HtmlFrame document={prepared.document} title={message.subject || "Message"} onLink={open} />
      {prepared.hasQuote && <QuoteToggle shown={showQuote} toggle={() => setShowQuote((v) => !v)} />}
      {!!notice && <Text style={s.error}>{notice}</Text>}
    </View>
  );
}

function People({ label, list }: { label: string; list: Address[] | null }) {
  if (!list?.length) return null;
  return (
    <Text selectable style={s.muted}>
      {label} : {addressText(list)}
    </Text>
  );
}

function Attachments({ inbox, list }: { inbox: Inbox; list: Attachment[] }) {
  const [error, setError] = useState("");
  const web = Platform.OS === "web";
  return (
    <View style={{ gap: 6 }}>
      <Text style={[s.muted, { fontWeight: "600" }]}>
        {list.length === 1 ? "1 pièce jointe" : `${list.length} pièces jointes`}
      </Text>
      {list.map((a) => (
        <Pressable
          key={a.blobId}
          accessibilityRole={web ? "button" : undefined}
          accessibilityLabel={`${a.name || "Pièce jointe"}, ${formatSize(a.size)}${web ? ", télécharger" : ""}`}
          disabled={!web}
          onPress={() => inbox.download(a).catch((e) => setError(errorText(e)))}
          style={({ pressed }) => [s.inline, s.attachment, { paddingRight: 12 }, pressed && s.pressed]}
        >
          <Icon name="paperclip" size={16} color={violet} />
          <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
            {a.name || "Pièce jointe"}
          </Text>
          <Text style={s.time}>{formatSize(a.size)}</Text>
          {web && <Icon name="download" size={16} color={violet} />}
        </Pressable>
      ))}
      {!web && <Text style={s.muted}>Les pièces jointes s’ouvrent depuis le webmail pour l’instant.</Text>}
      {!!error && <Text style={s.error}>{error}</Text>}
    </View>
  );
}

import { useEffect, useRef, useState } from "react";
import { BackHandler, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  addressText,
  formatSize,
  isEmpty,
  parseAddresses,
  type ComposeKind,
  type Outgoing,
} from "./compose";
import { Refused, type Inbox } from "./mail";
import { Action, Icon, IconButton, errorText, s, violet } from "../shared/ui";

const titles: Record<ComposeKind, string> = {
  new: "Nouveau message",
  reply: "Répondre",
  replyAll: "Répondre à tous",
  forward: "Transférer",
  draft: "Brouillon",
};

/** Words saying a file comes with the message, in what the person wrote (not the quote below). */
const MENTIONS = /\b(pi[eè]ces?[\s-]+jointes?|pj|ci[\s-]+joint(e|s|es)?|je (te |vous )?joins|attached|attachment)\b/i;

type Phase = "editing" | "sending" | "unconfirmed" | "closing";

export function Composer({
  inbox,
  kind,
  initial,
  draftId: initialDraft,
  close,
  sent,
  saved,
}: {
  inbox: Inbox;
  kind: ComposeKind;
  initial: Outgoing;
  draftId: string | null;
  close: () => void;
  sent: (o: Outgoing) => void;
  saved: () => void;
}) {
  const [to, setTo] = useState(addressText(initial.to));
  const [cc, setCc] = useState(addressText(initial.cc));
  const [bcc, setBcc] = useState(addressText(initial.bcc));
  const [copies, setCopies] = useState(initial.cc.length > 0 || initial.bcc.length > 0);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.body);
  const [attachments, setAttachments] = useState(initial.attachments);
  const [phase, setPhase] = useState<Phase>("editing");
  const [height, setHeight] = useState(260);
  const [error, setError] = useState("");
  const [warned, setWarned] = useState("");
  const draft = useRef(initialDraft);
  const busy = useRef(false);

  function current(): Outgoing | string {
    const fields = [to, cc, bcc].map(parseAddresses);
    const invalid = fields.flatMap((f) => f.invalid);
    if (invalid.length) return `Adresse invalide : ${invalid.join(", ")}`;
    return {
      ...initial,
      to: fields[0].list,
      cc: fields[1].list,
      bcc: fields[2].list,
      subject: subject.trim(),
      body,
      attachments,
    };
  }

  const changed =
    to !== addressText(initial.to) ||
    cc !== addressText(initial.cc) ||
    bcc !== addressText(initial.bcc) ||
    subject !== initial.subject ||
    body !== initial.body ||
    attachments.length !== initial.attachments.length;

  function leave() {
    if (phase === "sending") return;
    if (phase === "unconfirmed" || !changed) return close();
    setPhase("closing");
  }

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      leave();
      return true;
    });
    return () => sub.remove();
  });

  async function save() {
    const o = current();
    if (typeof o === "string") return setError(o);
    if (busy.current) return;
    busy.current = true;
    setError("");
    try {
      if (!isEmpty(o)) draft.current = await inbox.saveDraft(o, draft.current);
      saved();
    } catch (e) {
      setPhase("editing");
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  async function discard() {
    if (busy.current) return;
    busy.current = true;
    try {
      if (draft.current) await inbox.destroy(draft.current);
      close();
    } catch (e) {
      setPhase("editing");
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  async function send() {
    const o = current();
    if (typeof o === "string") return setError(o);
    if (!o.to.length && !o.cc.length && !o.bcc.length) return setError("Ajoutez au moins un destinataire.");
    const warning = !o.subject
      ? "Ce message n’a pas d’objet."
      : MENTIONS.test(body.split(/\n-- \n|\nLe .* a écrit :|\n-{5,} Message transféré/)[0]) && !attachments.length
        ? "Le message parle d’une pièce jointe, mais aucune n’est jointe."
        : "";
    if (warning && warned !== warning) {
      setWarned(warning);
      setError("");
      return;
    }
    if (busy.current) return;
    busy.current = true;
    setPhase("sending");
    setError("");
    setWarned("");
    let stage: "save" | "submit" = "save";
    try {
      draft.current = await inbox.saveDraft(o, draft.current);
      stage = "submit";
      await inbox.submit(draft.current, o.answering);
      sent(o);
    } catch (e) {
      // A lost answer to the submission can still mean delivery: never resubmit by ourselves.
      if (stage === "submit" && !(e instanceof Refused)) setPhase("unconfirmed");
      else setPhase("editing");
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  const editable = phase === "editing";
  return (
    <View style={{ flex: 1 }}>
      <View style={[s.between, { backgroundColor: "#f2eefb", paddingHorizontal: 10, paddingVertical: 6 }]}>
        <IconButton label="Fermer" icon="x" onPress={leave} disabled={phase === "sending"} />
        <Text accessibilityRole="header" numberOfLines={1} style={[s.bold, { flex: 1 }]}>
          {titles[kind]}
        </Text>
        <Action
          primary
          icon="send"
          label={phase === "sending" ? "Envoi…" : "Envoyer"}
          onPress={send}
          disabled={!editable}
        />
      </View>
      {phase === "closing" && (
        <View style={[s.reply, { margin: 14, marginTop: 14 }]}>
          <Text style={s.bold}>Garder ce message ?</Text>
          <View style={[s.inline, { flexWrap: "wrap" }]}>
            <Action primary icon="save" label="Enregistrer le brouillon" onPress={save} />
            <Action danger icon="trash-2" label="Supprimer" onPress={discard} />
            <Action label="Continuer" onPress={() => setPhase("editing")} />
          </View>
        </View>
      )}
      {(!!error || !!warned || phase === "unconfirmed") && (
        <View style={{ paddingHorizontal: 22, paddingTop: 12, gap: 8 }}>
          {!!error && (
            <Text accessibilityRole="alert" style={s.error}>
              {error}
            </Text>
          )}
          {!!warned && (
            <Text accessibilityRole="alert" style={s.text}>
              {warned} Appuyez à nouveau sur Envoyer pour l’envoyer quand même.
            </Text>
          )}
          {phase === "unconfirmed" && (
            <>
              <Text style={s.muted}>
                L’envoi n’a pas été confirmé. Le message est peut-être parti : vérifiez les Envoyés et les
                Brouillons avant de réessayer.
              </Text>
              <Action label="Fermer" icon="x" onPress={close} />
            </>
          )}
        </View>
      )}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={s.field}>
          <Text style={s.fieldLabel}>De</Text>
          <Text numberOfLines={1} style={[s.text, { flex: 1 }]}>
            {inbox.sender}
          </Text>
        </View>
        <AddressField label="À" value={to} onChange={setTo} editable={editable} autoFocus={kind === "new" || kind === "forward"}>
          {!copies && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Ajouter Cc et Cci"
              onPress={() => setCopies(true)}
              style={({ pressed }) => [{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }, pressed && s.pressed]}
            >
              <Text style={s.actionText}>Cc/Cci</Text>
            </Pressable>
          )}
        </AddressField>
        {copies && (
          <>
            <AddressField label="Cc" value={cc} onChange={setCc} editable={editable} />
            <AddressField label="Cci" value={bcc} onChange={setBcc} editable={editable} />
          </>
        )}
        <View style={s.field}>
          <TextInput
            accessibilityLabel="Objet"
            placeholder="Objet"
            placeholderTextColor="#8a8497"
            value={subject}
            onChangeText={setSubject}
            editable={editable}
            style={[s.fieldInput, { fontWeight: "600" }]}
          />
        </View>
        {attachments.length > 0 && (
          <View style={{ paddingHorizontal: 22, paddingTop: 12, gap: 6 }}>
            {attachments.map((a) => (
              <View key={a.blobId} style={[s.inline, s.attachment]}>
                <Icon name="paperclip" size={16} color={violet} />
                <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
                  {a.name || "Pièce jointe"}
                </Text>
                <Text style={s.time}>{formatSize(a.size)}</Text>
                <IconButton
                  label={`Retirer ${a.name || "la pièce jointe"}`}
                  icon="x"
                  disabled={!editable}
                  onPress={() => setAttachments((list) => list.filter((b) => b.blobId !== a.blobId))}
                />
              </View>
            ))}
          </View>
        )}
        <TextInput
          accessibilityLabel="Message"
          placeholder="Votre message"
          placeholderTextColor="#8a8497"
          multiline
          autoFocus={kind === "reply" || kind === "replyAll"}
          value={body}
          onChangeText={setBody}
          editable={editable}
          scrollEnabled={false}
          onContentSizeChange={(e) => {
            // Grows with the text; the measured height already counts the padding on web.
            const next = Math.ceil(e.nativeEvent.contentSize.height);
            setHeight((h) => (next > h ? next : h));
          }}
          style={[s.text, { height, padding: 22, textAlignVertical: "top" }]}
        />
        {editable && (
          <View style={{ paddingHorizontal: 22 }}>
            <Action icon="save" label="Enregistrer le brouillon" onPress={save} />
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function AddressField({
  label,
  value,
  onChange,
  editable,
  autoFocus,
  children,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  editable: boolean;
  autoFocus?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <View style={s.field}>
      <Text style={s.fieldLabel}>{label}</Text>
      <TextInput
        accessibilityLabel={label === "À" ? "Destinataires" : label}
        value={value}
        onChangeText={onChange}
        editable={editable}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        inputMode="email"
        multiline
        style={s.fieldInput}
      />
      {children}
    </View>
  );
}

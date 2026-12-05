import * as DocumentPicker from "expo-document-picker";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  addressText,
  completeAddress,
  formatAddress,
  isEmpty,
  suggestContacts,
  type Address,
  parseAddresses,
  type ComposeKind,
  type Outgoing,
} from "./compose";
import { Refused, type Inbox } from "./mail";
import { Action, Avatar, Icon, IconButton, errorText, s, violet } from "../shared/ui";
import { formatSize, t } from "../i18n";

/** Words saying a file comes with the message, in what the person wrote (not the quote below). */
const MENTIONS = /\b(pi[eè]ces?[\s-]+jointes?|pj|ci[\s-]+joint(e|s|es)?|je (te |vous )?joins|attached|attachment)\b/i;

/** Where what the person wrote ends: their signature, or the quote of a reply or a forward, in either language. */
const OWN_TEXT_END = /\n-- \n|\nLe .* a écrit :|\nOn .* wrote:|\n-{5,} (Message transféré|Forwarded message)/;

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
  /** Files on their way to the server, by a key of their own. */
  const [uploading, setUploading] = useState<{ key: string; name: string }[]>([]);
  const [phase, setPhase] = useState<Phase>("editing");
  const [height, setHeight] = useState(260);
  const [error, setError] = useState("");
  const [warned, setWarned] = useState("");
  const draft = useRef(initialDraft);
  const [contacts, setContacts] = useState<Address[]>([]);
  useEffect(() => {
    let active = true;
    inbox.contacts().then((list) => active && setContacts(list));
    return () => {
      active = false;
    };
  }, [inbox]);
  const busy = useRef(false);

  function current(): Outgoing | string {
    const fields = [to, cc, bcc].map(parseAddresses);
    const invalid = fields.flatMap((f) => f.invalid);
    if (invalid.length) return t.invalidAddress(invalid.join(", "));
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

  async function attach() {
    const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (picked.canceled) return;
    setError("");
    await Promise.all(
      picked.assets.map(async (asset, i) => {
        const key = `${Date.now()}-${i}`;
        const name = asset.name || t.attachmentFile;
        setUploading((list) => [...list, { key, name }]);
        try {
          const added = await inbox.upload({
            name,
            type: asset.mimeType || asset.file?.type || "application/octet-stream",
            size: asset.size ?? asset.file?.size ?? 0,
            uri: asset.uri,
            content: asset.file,
          });
          setAttachments((list) => [...list, added]);
        } catch (e) {
          setError(e instanceof Refused ? errorText(e) : t.uploadFailed(name));
        } finally {
          setUploading((list) => list.filter((u) => u.key !== key));
        }
      }),
    );
  }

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
      if (draft.current) await inbox.destroy([draft.current]);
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
    if (!o.to.length && !o.cc.length && !o.bcc.length) return setError(t.needRecipient);
    const warning = !o.subject
      ? t.noSubjectWarning
      : MENTIONS.test(body.split(OWN_TEXT_END)[0]) && !attachments.length
        ? t.missingAttachment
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
  const ready = editable && !uploading.length;
  return (
    <View style={{ flex: 1 }}>
      <View style={[s.between, { backgroundColor: "#f2eefb", paddingHorizontal: 10, paddingVertical: 6 }]}>
        <IconButton label={t.close} icon="x" onPress={leave} disabled={phase === "sending"} />
        <Text accessibilityRole="header" numberOfLines={1} style={[s.bold, { flex: 1 }]}>
          {t.composeTitles[kind]}
        </Text>
        {editable && <IconButton label={t.attach} icon="paperclip" onPress={() => void attach()} />}
        <Action
          primary
          icon="send"
          label={phase === "sending" ? t.sending : t.send}
          onPress={send}
          disabled={!ready}
        />
      </View>
      {phase === "closing" && (
        <View style={[s.reply, { margin: 14, marginTop: 14 }]}>
          <Text style={s.bold}>{t.keepMessage}</Text>
          <View style={[s.inline, { flexWrap: "wrap" }]}>
            <Action primary icon="save" label={t.saveDraft} onPress={save} />
            <Action danger icon="trash-2" label={t.delete} onPress={discard} />
            <Action label={t.continue} onPress={() => setPhase("editing")} />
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
              {warned} {t.sendAnyway}
            </Text>
          )}
          {phase === "unconfirmed" && (
            <>
              <Text style={s.muted}>
                {t.unconfirmed}
              </Text>
              <Action label={t.close} icon="x" onPress={close} />
            </>
          )}
        </View>
      )}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={s.field}>
          <Text style={s.fieldLabel}>{t.from}</Text>
          <Text numberOfLines={1} style={[s.text, { flex: 1 }]}>
            {inbox.sender}
          </Text>
        </View>
        <AddressField contacts={contacts} label={t.to} accessibilityLabel={t.recipients} value={to} onChange={setTo} editable={editable} autoFocus={kind === "new" || kind === "forward"}>
          {!copies && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.addCopies}
              onPress={() => setCopies(true)}
              style={({ pressed }) => [{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }, pressed && s.pressed]}
            >
              <Text style={s.actionText}>{t.copies}</Text>
            </Pressable>
          )}
        </AddressField>
        {copies && (
          <>
            <AddressField contacts={contacts} label={t.cc} value={cc} onChange={setCc} editable={editable} />
            <AddressField contacts={contacts} label={t.bcc} value={bcc} onChange={setBcc} editable={editable} />
          </>
        )}
        <View style={s.field}>
          <TextInput
            accessibilityLabel={t.subject}
            placeholder={t.subject}
            placeholderTextColor="#8a8497"
            value={subject}
            onChangeText={setSubject}
            editable={editable}
            style={[s.fieldInput, { fontWeight: "600" }]}
          />
        </View>
        {attachments.length + uploading.length > 0 && (
          <View style={{ paddingHorizontal: 22, paddingTop: 12, gap: 6 }}>
            {uploading.map((u) => (
              <View key={u.key} accessibilityLabel={`${u.name}, ${t.uploading}`} style={[s.inline, s.attachment, { paddingRight: 12 }]}>
                <ActivityIndicator color={violet} />
                <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
                  {u.name}
                </Text>
                <Text style={s.time}>{t.uploading}</Text>
              </View>
            ))}
            {attachments.map((a) => (
              <View key={a.blobId} style={[s.inline, s.attachment]}>
                <Icon name="paperclip" size={16} color={violet} />
                <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
                  {a.name || t.attachment}
                </Text>
                <Text style={s.time}>{formatSize(a.size)}</Text>
                <IconButton
                  label={t.removeAttachment(a.name)}
                  icon="x"
                  disabled={!editable}
                  onPress={() => setAttachments((list) => list.filter((b) => b.blobId !== a.blobId))}
                />
              </View>
            ))}
          </View>
        )}
        <TextInput
          accessibilityLabel={t.body}
          placeholder={t.bodyPlaceholder}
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
          <View style={[s.inline, { paddingHorizontal: 22, flexWrap: "wrap" }]}>
            <Action icon="paperclip" label={t.attach} onPress={() => void attach()} />
            <Action icon="save" label={t.saveDraft} onPress={save} disabled={!ready} />
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function AddressField({
  contacts,
  label,
  accessibilityLabel,
  value,
  onChange,
  editable,
  autoFocus,
  children,
}: {
  /** Known people, the most written with first: suggested as the address is typed. */
  contacts: Address[];
  label: string;
  accessibilityLabel?: string;
  value: string;
  onChange: (v: string) => void;
  editable: boolean;
  autoFocus?: boolean;
  children?: React.ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  const typed = value.split(/[,;]/).at(-1) ?? "";
  const chosen = parseAddresses(value.slice(0, value.length - typed.length)).list;
  const suggestions = focused && editable ? suggestContacts(contacts, typed, chosen) : [];
  return (
    <View>
      <View style={s.field}>
        <Text style={s.fieldLabel}>{label}</Text>
        <TextInput
          accessibilityLabel={accessibilityLabel ?? label}
          value={value}
          onChangeText={onChange}
          onFocus={() => setFocused(true)}
          // Later than a tap on a suggestion, which would otherwise vanish first.
          onBlur={() => setTimeout(() => setFocused(false), 200)}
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
      {suggestions.length > 0 && (
        <View accessibilityRole="list" style={s.suggestions}>
          {suggestions.map((c) => (
            <Pressable
              key={c.email}
              accessibilityRole="button"
              accessibilityLabel={formatAddress(c)}
              onPress={() => onChange(completeAddress(value, c))}
              style={({ pressed }) => [s.inline, s.suggestion, pressed && s.pressed]}
            >
              <Avatar name={c.name} address={c.email} />
              <View style={{ flex: 1 }}>
                {!!c.name && (
                  <Text numberOfLines={1} style={s.bold}>
                    {c.name}
                  </Text>
                )}
                <Text numberOfLines={1} style={s.muted}>
                  {c.email}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

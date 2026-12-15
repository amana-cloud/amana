import * as DocumentPicker from 'expo-document-picker';
import { type ComponentRef, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { formatSize, t } from '../i18n';
import { c } from '../shared/theme';
import { Action, Avatar, errorText, Icon, IconButton, s } from '../shared/ui';
import {
  type Address,
  addressText,
  type ComposeKind,
  formatAddress,
  isEmpty,
  type Outgoing,
  parseAddresses,
  sameAddress,
  suggestContacts,
} from './compose';
import { type Inbox, Refused } from './mail';

/** Words saying a file comes with the message, in what the person wrote (not the quote below). */
const MENTIONS = /\b(pi[eè]ces?[\s-]+jointes?|pj|ci[\s-]+joint(e|s|es)?|je (te |vous )?joins|attached|attachment)\b/i;

/** Where what the person wrote ends: their signature. */
const OWN_TEXT_END = /\n-- \n/;

/** The fields of the composer are plain: no browser focus ring around them on the web. */
const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

type Phase = 'editing' | 'sending' | 'unconfirmed' | 'closing';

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
  const [to, setTo] = useState(initial.to);
  const [cc, setCc] = useState(initial.cc);
  const [bcc, setBcc] = useState(initial.bcc);
  // What is typed in each recipient field and not yet an address of its own.
  const [typed, setTyped] = useState({ to: '', cc: '', bcc: '' });
  const [copies, setCopies] = useState(initial.cc.length > 0 || initial.bcc.length > 0);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.body);
  // The message answered or forwarded, kept out of the way until the person asks to see it.
  const [quote, setQuote] = useState(initial.quote);
  const [attachments, setAttachments] = useState(initial.attachments);
  /** Files on their way to the server, by a key of their own. */
  const [uploading, setUploading] = useState<{ key: string; name: string }[]>([]);
  const [phase, setPhase] = useState<Phase>('editing');
  const [height, setHeight] = useState(200);
  const [error, setError] = useState('');
  const [warned, setWarned] = useState('');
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
    const extra = { to: parseAddresses(typed.to), cc: parseAddresses(typed.cc), bcc: parseAddresses(typed.bcc) };
    const invalid = [...extra.to.invalid, ...extra.cc.invalid, ...extra.bcc.invalid];
    if (invalid.length) {
      return t.invalidAddress(invalid.join(', '));
    }
    return {
      ...initial,
      to: [...to, ...extra.to.list],
      cc: [...cc, ...extra.cc.list],
      bcc: [...bcc, ...extra.bcc.list],
      subject: subject.trim(),
      body,
      quote,
      attachments,
    };
  }

  const changed =
    addressText(to) !== addressText(initial.to) ||
    addressText(cc) !== addressText(initial.cc) ||
    addressText(bcc) !== addressText(initial.bcc) ||
    !!(typed.to || typed.cc || typed.bcc) ||
    subject !== initial.subject ||
    body !== initial.body ||
    quote !== initial.quote ||
    attachments.length !== initial.attachments.length;

  function leave() {
    if (phase === 'sending') {
      return;
    }
    if (phase === 'unconfirmed' || !changed) {
      return close();
    }
    setPhase('closing');
  }

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      leave();
      return true;
    });
    return () => sub.remove();
  });

  async function attach() {
    const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (picked.canceled) {
      return;
    }
    setError('');
    await Promise.all(
      picked.assets.map(async (asset, i) => {
        const key = `${Date.now()}-${i}`;
        const name = asset.name || t.attachmentFile;
        setUploading((list) => [...list, { key, name }]);
        try {
          const added = await inbox.upload({
            name,
            type: asset.mimeType || asset.file?.type || 'application/octet-stream',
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
    if (typeof o === 'string') {
      return setError(o);
    }
    if (busy.current) {
      return;
    }
    busy.current = true;
    setError('');
    try {
      if (!isEmpty(o)) {
        draft.current = await inbox.saveDraft(o, draft.current);
      }
      saved();
    } catch (e) {
      setPhase('editing');
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  async function discard() {
    if (busy.current) {
      return;
    }
    busy.current = true;
    try {
      if (draft.current) {
        await inbox.destroy([draft.current]);
      }
      close();
    } catch (e) {
      setPhase('editing');
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  async function send() {
    const o = current();
    if (typeof o === 'string') {
      return setError(o);
    }
    if (!o.to.length && !o.cc.length && !o.bcc.length) {
      return setError(t.needRecipient);
    }
    const warning = !o.subject
      ? t.noSubjectWarning
      : MENTIONS.test(body.split(OWN_TEXT_END)[0]) && !attachments.length
        ? t.missingAttachment
        : '';
    if (warning && warned !== warning) {
      setWarned(warning);
      setError('');
      return;
    }
    if (busy.current) {
      return;
    }
    busy.current = true;
    setPhase('sending');
    setError('');
    setWarned('');
    let stage: 'save' | 'submit' = 'save';
    try {
      draft.current = await inbox.saveDraft(o, draft.current);
      stage = 'submit';
      await inbox.submit(draft.current, o.answering);
      sent(o);
    } catch (e) {
      // A lost answer to the submission can still mean delivery: never resubmit by ourselves.
      if (stage === 'submit' && !(e instanceof Refused)) {
        setPhase('unconfirmed');
      } else {
        setPhase('editing');
      }
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  }

  const editable = phase === 'editing';
  const ready = editable && !uploading.length;
  const field = (name: 'to' | 'cc' | 'bcc') => ({
    text: typed[name],
    setText: (text: string) => setTyped((all) => ({ ...all, [name]: text })),
  });
  return (
    <View style={{ flex: 1, backgroundColor: c.card }}>
      <View style={[s.between, { backgroundColor: c.tint, paddingHorizontal: 6, paddingVertical: 6, gap: 0 }]}>
        <IconButton label={t.close} icon="x" onPress={leave} disabled={phase === 'sending'} />
        <Text accessibilityRole="header" numberOfLines={1} style={[s.bold, { flex: 1, paddingLeft: 4 }]}>
          {t.composeTitles[kind]}
        </Text>
        {editable && <IconButton label={t.attach} icon="paperclip" onPress={() => void attach()} />}
        {editable && <IconButton label={t.saveDraft} icon="save" onPress={save} disabled={!ready} />}
        <View style={{ paddingLeft: 6 }}>
          <Action
            primary
            icon="send"
            label={phase === 'sending' ? t.sending : t.send}
            onPress={send}
            disabled={!ready}
          />
        </View>
      </View>
      {phase === 'closing' && (
        <View style={[s.reply, { margin: 14 }]}>
          <Text style={s.bold}>{t.keepMessage}</Text>
          <View style={[s.inline, { flexWrap: 'wrap' }]}>
            <Action primary icon="save" label={t.saveDraft} onPress={save} />
            <Action danger icon="trash-2" label={t.delete} onPress={discard} />
            <Action label={t.continue} onPress={() => setPhase('editing')} />
          </View>
        </View>
      )}
      {(!!error || !!warned || phase === 'unconfirmed') && (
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
          {phase === 'unconfirmed' && (
            <>
              <Text style={s.muted}>{t.unconfirmed}</Text>
              <Action label={t.close} icon="x" onPress={close} />
            </>
          )}
        </View>
      )}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40, flexGrow: 1 }}>
        <View style={s.field}>
          <Text style={s.fieldLabel}>{t.from}</Text>
          <Text numberOfLines={1} style={[s.text, { flex: 1, paddingVertical: 12 }]}>
            {inbox.sender}
          </Text>
        </View>
        <AddressField
          contacts={contacts}
          label={t.to}
          accessibilityLabel={t.recipients}
          list={to}
          setList={setTo}
          {...field('to')}
          editable={editable}
          autoFocus={kind === 'new' || kind === 'forward'}
        >
          {!copies && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.addCopies}
              onPress={() => setCopies(true)}
              style={({ pressed }) => [
                { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
                pressed && s.pressed,
              ]}
            >
              <Text style={s.actionText}>{t.copies}</Text>
            </Pressable>
          )}
        </AddressField>
        {copies && (
          <>
            <AddressField
              contacts={contacts}
              label={t.cc}
              list={cc}
              setList={setCc}
              {...field('cc')}
              editable={editable}
            />
            <AddressField
              contacts={contacts}
              label={t.bcc}
              list={bcc}
              setList={setBcc}
              {...field('bcc')}
              editable={editable}
            />
          </>
        )}
        <View style={s.field}>
          <TextInput
            accessibilityLabel={t.subject}
            placeholder={t.subject}
            placeholderTextColor={c.muted}
            value={subject}
            // Wrapped whole, as Gmail shows it, not scrolled to its end: one line of text all the same.
            multiline
            submitBehavior="blurAndSubmit"
            onChangeText={(text) => setSubject(text.replace(/[\r\n]+/g, ' '))}
            editable={editable}
            style={[s.fieldInput, { fontWeight: '600' }, plain]}
          />
        </View>
        {attachments.length + uploading.length > 0 && (
          <View style={{ paddingHorizontal: 22, paddingTop: 12, gap: 6 }}>
            {uploading.map((u) => (
              <View
                key={u.key}
                accessibilityLabel={`${u.name}, ${t.uploading}`}
                style={[s.inline, s.attachment, { paddingRight: 12 }]}
              >
                <ActivityIndicator color={c.accentText} />
                <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
                  {u.name}
                </Text>
                <Text style={s.time}>{t.uploading}</Text>
              </View>
            ))}
            {attachments.map((a) => (
              <View key={a.blobId} style={[s.inline, s.attachment]}>
                <Icon name="paperclip" size={16} color={c.accentText} />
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
          placeholderTextColor={c.muted}
          multiline
          autoFocus={kind === 'reply' || kind === 'replyAll'}
          value={body}
          onChangeText={setBody}
          editable={editable}
          scrollEnabled={false}
          // The cursor starts at the top, above the signature, where the person writes.
          selection={kind === 'draft' ? undefined : body === initial.body ? { start: 0, end: 0 } : undefined}
          onContentSizeChange={(e) => {
            // Grows with the text; the measured height already counts the padding on web.
            const next = Math.ceil(e.nativeEvent.contentSize.height);
            setHeight((h) => Math.max(next, h));
          }}
          style={[s.text, { height, paddingHorizontal: 22, paddingTop: 18, textAlignVertical: 'top' }, plain]}
        />
        {!!quote && (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={t.quoteEditable}
            disabled={!editable}
            onPress={() => {
              // Shown, the quote joins the text: the person may cut or answer it inline.
              setBody((text) => `${text.replace(/\s+$/, '')}\n\n${quote}`);
              setQuote('');
            }}
            style={({ pressed }) => [
              s.inline,
              { alignSelf: 'flex-start', minHeight: 44, marginHorizontal: 22 },
              pressed && s.pressed,
            ]}
          >
            <Icon name="more-horizontal" size={18} color={c.accentText} />
            <Text style={s.actionText}>{kind === 'forward' ? t.showForwarded : t.showQuote}</Text>
          </Pressable>
        )}
      </ScrollView>
    </View>
  );
}

/**
 * Recipients as chips, with a field to type more: an address becomes a chip at a comma, a
 * semicolon or on leaving the field; known people are suggested as one types.
 */
function AddressField({
  contacts,
  label,
  accessibilityLabel,
  list,
  setList,
  text,
  setText,
  editable,
  autoFocus,
  children,
}: {
  /** Known people, the most written with first: suggested as the address is typed. */
  contacts: Address[];
  label: string;
  accessibilityLabel?: string;
  list: Address[];
  setList: (list: Address[]) => void;
  text: string;
  setText: (text: string) => void;
  editable: boolean;
  autoFocus?: boolean;
  children?: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const suggestions = focused && editable ? suggestContacts(contacts, text, list) : [];

  const add = (found: Address[]) => setList([...list, ...found.filter((a) => !list.some((b) => sameAddress(a, b)))]);
  /** Turns what was typed into chips, keeping what doesn't read as an address yet. */
  function commit(value: string, all = false) {
    const parts = value.split(/[,;\n]/);
    const done = all ? parts : parts.slice(0, -1);
    const rest = all ? '' : parts[parts.length - 1];
    const parsed = parseAddresses(done.join(','));
    if (parsed.list.length) {
      add(parsed.list);
    }
    setText([...parsed.invalid, rest.trimStart()].filter(Boolean).join(', '));
  }

  return (
    <View>
      <View style={[s.field, { alignItems: 'flex-start' }]}>
        <Text style={[s.fieldLabel, { paddingTop: 13 }]}>{label}</Text>
        <Pressable
          accessible={false}
          onPress={() => input.current?.focus()}
          style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingVertical: 6 }}
        >
          {list.map((a) => (
            <Pressable
              key={a.email}
              accessibilityRole="button"
              accessibilityLabel={t.removeRecipient(formatAddress(a))}
              disabled={!editable}
              onPress={() => setList(list.filter((b) => !sameAddress(a, b)))}
              style={({ pressed }) => [s.recipient, pressed && s.pressed]}
            >
              <Text numberOfLines={1} style={s.recipientText}>
                {a.name || a.email}
              </Text>
              {editable && <Icon name="x" size={14} color={c.subtle} />}
            </Pressable>
          ))}
          <TextInput
            ref={input}
            accessibilityLabel={accessibilityLabel ?? label}
            value={text}
            onChangeText={(value) => (/[,;\n]/.test(value) ? commit(value) : setText(value))}
            onKeyPress={(e) => {
              // Backspace in an empty field takes back the last recipient.
              if (e.nativeEvent.key === 'Backspace' && !text && list.length) {
                setList(list.slice(0, -1));
              }
            }}
            onSubmitEditing={() => commit(text, true)}
            onFocus={() => setFocused(true)}
            // Later than a tap on a suggestion, which would otherwise vanish first.
            onBlur={() =>
              setTimeout(() => {
                setFocused(false);
                commit(text, true);
              }, 200)
            }
            editable={editable}
            autoFocus={autoFocus}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            inputMode="email"
            blurOnSubmit={false}
            style={[
              s.fieldInput,
              { flexGrow: 1, flexBasis: 60, minWidth: 60, minHeight: 36, paddingVertical: 6 },
              plain,
            ]}
          />
        </Pressable>
        {children}
      </View>
      {suggestions.length > 0 && (
        <View accessibilityRole="list" style={s.suggestions}>
          {suggestions.map((c) => (
            <Pressable
              key={c.email}
              accessibilityRole="button"
              accessibilityLabel={formatAddress(c)}
              onPress={() => {
                add([c]);
                setText('');
                input.current?.focus();
              }}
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

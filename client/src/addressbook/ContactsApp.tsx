import {
  ArrowLeft,
  BookUser,
  Building2,
  Download,
  Mail,
  Menu,
  Phone,
  Plus,
  Upload,
  Users,
  UsersRound,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { Avatar } from '../components/Avatar';
import { IconButton } from '../components/IconButton';
import { Wordmark } from '../components/Logo';
import { SearchField } from '../components/SearchField';
import { Toast } from '../components/Toast';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { ContactsApi } from '../mail/source';
import { NotificationBell } from '../notifications/Notifications';
import type {
  AccountDetails,
  Contact,
  ContactCard,
  DirectoryEntry,
  NewContactCard,
  OrganizationDirectory,
} from '../types';
import { ContactDialog } from './ContactDialog';
import { emptyCard, searchCards, sortCards } from './cards';
import { duplicates, importPlan, mergeCards, parseContacts, serializeVCards } from './exchange';
import { GroupDialog } from './GroupDialog';
import { addressBookChanged } from './useAddressBook';

interface Props {
  onSwitchApp: (app: AppId) => void;
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
  /** Absent when the server keeps no contacts. */
  contacts?: ContactsApi;
  /** Opens a new message to them (a group's members), in the mail. */
  onWrite: (to: Contact | Contact[]) => void;
}

/** The person's own cards, their groups of them, or the organization's people or shared mailboxes. */
type Section = 'mine' | 'lists' | 'people' | 'groups';

type Selected = { section: Section; id: string } | null;

const DANGER = 'btn bg-danger-emphasis text-canvas hover:opacity-90';

/** The address book: the person's cards, and who is in their organization; a new message to any of them. */
export default function ContactsApp({ onSwitchApp, loadAccount, onOpenAdmin, contacts: api, onWrite }: Props) {
  const { t, plural } = useI18n();
  const [section, setSection] = useState<Section>('mine');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Selected>(null);
  /** On small screens, the side panel opens over the page. */
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);

  const [cards, setCards] = useState<ContactCard[] | null>(null);
  const [cardsFailed, setCardsFailed] = useState(false);
  const [directory, setDirectory] = useState<OrganizationDirectory | null>(null);
  const [directoryFailed, setDirectoryFailed] = useState(false);

  useEffect(() => {
    if (!api) {
      return;
    }
    let current = true;
    api.list().then(
      (list) => current && setCards(list),
      (error) => {
        console.error(error);
        if (current) {
          setCardsFailed(true);
        }
      },
    );
    api.directory().then(
      (found) => current && setDirectory(found),
      (error) => {
        console.error(error);
        if (current) {
          setDirectoryFailed(true);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api]);

  /** The form open: a new card (card null), or one being changed. */
  const [editor, setEditor] = useState<{ card: ContactCard | null; initial: NewContactCard } | null>(null);
  /** A group's form open: a new group (card null), or one being changed. */
  const [groupEditor, setGroupEditor] = useState<{ card: ContactCard | null } | null>(null);
  const people = useMemo(() => (cards ?? []).filter((c) => c.kind !== 'group'), [cards]);
  const groups = useMemo(() => (cards ?? []).filter((c) => c.kind === 'group'), [cards]);

  const saveGroup = ({ name, members }: { name: string; members: string[] }) => {
    if (!api || !groupEditor) {
      return;
    }
    const { card } = groupEditor;
    setGroupEditor(null);
    const next: NewContactCard = { ...emptyCard, ...card, givenName: name, surname: '', kind: 'group', members };
    (card ? api.update(card, next) : api.create(next)).then(
      (saved) => {
        setCards((list) => sortCards([...(list ?? []).filter((c) => c.id !== saved.id), saved]));
        setSection('lists');
        setSelected({ section: 'lists', id: saved.id });
      },
      (error) => {
        console.error(error);
        setNotice(t.contactNotSaved);
      },
    );
  };

  const save = (next: NewContactCard) => {
    if (!api || !editor) {
      return;
    }
    const { card } = editor;
    setEditor(null);
    (card ? api.update(card, next) : api.create(next)).then(
      (saved) => {
        setCards((list) => sortCards([...(list ?? []).filter((c) => c.id !== saved.id), saved]));
        setSection('mine');
        setSelected({ section: 'mine', id: saved.id });
        addressBookChanged();
      },
      (error) => {
        console.error(error);
        // Refused: the form comes back as it was filled in, nothing typed is lost.
        setEditor({ card, initial: next });
        setNotice(t.contactNotSaved);
      },
    );
  };

  /** Gone from the list at once; back if the server refuses. */
  const remove = (card: ContactCard) => {
    if (!api) {
      return;
    }
    setSelected(null);
    setCards((list) => list?.filter((c) => c.id !== card.id) ?? null);
    api.remove(card).then(addressBookChanged, (error) => {
      console.error(error);
      setCards((list) => sortCards([...(list ?? []), card]));
      setNotice(t.contactNotSaved);
    });
  };

  /** A vCard or CSV file's cards added; those of an address already kept merged into its card. */
  const fileInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const importFile = async (file: File) => {
    if (!api || !cards) {
      return;
    }
    const incoming = parseContacts(await file.text());
    if (incoming.length === 0) {
      setNotice(t.nothingToImport);
      return;
    }
    const { create, update } = importPlan(incoming, cards);
    setImporting(true);
    try {
      if (create.length > 0) {
        await api.createMany(create);
      }
      for (const { card, next } of update) {
        await api.update(card, next);
      }
      setNotice(t.contactsImported(create.length, update.length));
    } catch (error) {
      console.error(error);
      setNotice(t.contactsNotImported);
    } finally {
      setImporting(false);
      // What the server has now, whatever it took.
      api.list().then(setCards, console.error);
      addressBookChanged();
    }
  };
  /** Cards of one person (sharing an address): one card each, the first keeping what the others add. */
  const doubles = useMemo(() => duplicates(cards ?? []), [cards]);
  const mergeDuplicates = async () => {
    if (!api) {
      return;
    }
    setImporting(true);
    try {
      for (const [kept, ...others] of doubles) {
        await api.update(kept, others.reduce<NewContactCard>(mergeCards, kept));
        for (const other of others) {
          await api.remove(other);
        }
      }
      setNotice(t.duplicatesMerged(doubles.length));
    } catch (error) {
      console.error(error);
      setNotice(t.contactNotSaved);
    } finally {
      setImporting(false);
      setSelected(null);
      api.list().then(setCards, console.error);
      addressBookChanged();
    }
  };

  /** The person's cards, as a vCard file other apps read. */
  const exportCards = () => {
    const url = URL.createObjectURL(new Blob([serializeVCards(cards ?? [])], { type: 'text/vcard' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'contacts.vcf';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const entries: (ContactCard | DirectoryEntry)[] = useMemo(() => {
    if (section === 'mine') {
      return searchCards(people, query);
    }
    if (section === 'lists') {
      return searchCards(groups, query);
    }
    const list = (section === 'people' ? directory?.people : directory?.groups) ?? [];
    const found = new Set(searchCards(list.map(entryCard), query).map((c) => c.id));
    return list.filter((e) => found.has(e.id));
  }, [section, people, groups, directory, query]);

  const own = section === 'mine' || section === 'lists';
  const loading = own ? cards === null && !cardsFailed : directory === null && !directoryFailed;
  const failed = own ? cardsFailed : directoryFailed;
  const openCard =
    selected?.section === 'mine' || selected?.section === 'lists'
      ? cards?.find((c) => c.id === selected.id)
      : undefined;
  const openEntry =
    selected && selected.section !== 'mine' && selected.section !== 'lists'
      ? (selected.section === 'people' ? directory?.people : directory?.groups)?.find((e) => e.id === selected.id)
      : undefined;
  /** A card of the person's already holding this address. */
  const cardWith = (email: string) => cards?.find((c) => c.emails.some((e) => e.toLowerCase() === email.toLowerCase()));

  const go = (next: Section) => {
    setSection(next);
    setSelected(null);
    setMenuOpen(false);
  };

  const switcher = (
    <div className="flex items-center gap-0.5">
      <NotificationBell />
      <AppSwitcher current="contacts" onSwitch={onSwitchApp} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
    </div>
  );
  const sections: { id: Section; icon: typeof BookUser; label: string; count?: number }[] = [
    { id: 'mine', icon: BookUser, label: t.myContacts, count: cards ? people.length : undefined },
    { id: 'lists', icon: UsersRound, label: t.contactGroups, count: cards ? groups.length : undefined },
    { id: 'people', icon: Users, label: t.colleagues, count: directory?.people.length },
    { id: 'groups', icon: Building2, label: t.sharedMailboxes, count: directory?.groups.length },
  ];
  const title = sections.find((s) => s.id === section)?.label ?? '';

  return (
    <div className="bg-sidebar grid h-dvh grid-cols-[var(--sidebar-width)_minmax(0,1fr)] max-lg:grid-cols-[minmax(0,1fr)]">
      <aside
        className={cx(
          'bg-sidebar text-sidebar-fg flex min-h-0 flex-col overflow-y-auto p-3',
          'max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-30 max-lg:w-[272px] max-lg:transition-[translate,visibility] max-lg:duration-200 max-lg:ease-[ease]',
          // Closed on small screens: off screen, and hidden so Tab and screen readers skip it too.
          menuOpen ? 'max-lg:shadow-lg' : 'max-lg:invisible max-lg:-translate-x-full',
        )}
      >
        <div className="mt-1 mb-5 flex items-center justify-between gap-2">
          <Wordmark className="text-sidebar-fg-active h-10 px-2" />
          {switcher}
        </div>
        {api && (
          <button
            type="button"
            className="btn bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover mb-5 h-11 w-full justify-start gap-3 rounded-lg px-4 font-semibold shadow-[0_1px_0_rgb(0_0_0/0.2)]"
            onClick={() => {
              setMenuOpen(false);
              setEditor({ card: null, initial: emptyCard });
            }}
          >
            <Plus size={16} strokeWidth={2} />
            {t.newContact}
          </button>
        )}
        <nav aria-label={t.appNames.contacts} className="flex flex-col gap-0.5">
          {sections.map(({ id, icon: Icon, label, count }) => (
            <div key={id}>
              {id === 'people' && (
                <h2 className="text-sidebar-fg mt-4 mb-1 px-3 text-xs font-semibold tracking-[0.04em] uppercase">
                  {t.organizationDirectory}
                </h2>
              )}
              <button
                type="button"
                aria-current={section === id ? 'page' : undefined}
                className={cx(
                  'flex h-9 w-full items-center gap-3 rounded-md px-3 text-left transition-colors',
                  section === id
                    ? 'bg-sidebar-active text-sidebar-fg-active font-semibold'
                    : 'hover:bg-sidebar-hover hover:text-sidebar-fg-active',
                )}
                onClick={() => go(id)}
              >
                <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="flex-1 truncate">{label}</span>
                {count !== undefined && <span className="text-xs tabular-nums opacity-80">{count}</span>}
              </button>
            </div>
          ))}
        </nav>
        {api && (
          <div className="mt-auto flex flex-col gap-0.5 pt-4">
            <input
              ref={fileInput}
              type="file"
              accept=".vcf,.vcard,.csv,text/vcard,text/csv"
              className="hidden"
              aria-label={t.importContacts}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) {
                  void importFile(file);
                }
              }}
            />
            <button
              type="button"
              disabled={importing || !cards}
              className="hover:bg-sidebar-hover hover:text-sidebar-fg-active flex h-9 w-full items-center gap-3 rounded-md px-3 text-left transition-colors disabled:opacity-60"
              onClick={() => fileInput.current?.click()}
            >
              <Upload size={16} strokeWidth={1.75} aria-hidden="true" />
              {t.importContacts}
            </button>
            <button
              type="button"
              disabled={!cards?.length}
              className="hover:bg-sidebar-hover hover:text-sidebar-fg-active flex h-9 w-full items-center gap-3 rounded-md px-3 text-left transition-colors disabled:opacity-60"
              onClick={exportCards}
            >
              <Download size={16} strokeWidth={1.75} aria-hidden="true" />
              {t.exportContacts}
            </button>
          </div>
        )}
      </aside>
      {menuOpen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t.closeMenu}
          className="max-lg:bg-backdrop hidden max-lg:fixed max-lg:inset-0 max-lg:z-25 max-lg:block max-lg:cursor-default"
          onClick={() => setMenuOpen(false)}
        />
      )}

      <main className="bg-canvas mt-2 flex min-h-0 flex-col overflow-hidden rounded-tl-xl max-lg:m-0 max-lg:rounded-none">
        <div className="border-line border-b px-4 py-2">
          <SearchField
            query={query}
            onChange={(q) => {
              setQuery(q);
              setSelected(null);
            }}
            label={t.searchContacts}
          />
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(280px,360px)_minmax(0,1fr)] max-lg:grid-cols-1">
          <section
            aria-label={title}
            className={cx('border-line flex min-h-0 flex-col border-r max-lg:border-r-0', selected && 'max-lg:hidden')}
          >
            <header className="border-line flex flex-col gap-3 border-b px-4 py-3">
              <div className="flex items-center gap-2">
                <IconButton
                  icon={Menu}
                  label={t.menu}
                  className="hidden max-lg:inline-grid"
                  onClick={() => setMenuOpen(true)}
                />
                <div className="hidden max-lg:block">{switcher}</div>
                <h1 className="mr-auto text-xl font-semibold tracking-[-0.01em]">{title}</h1>
                {api && section === 'lists' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => setGroupEditor({ card: null })}
                  >
                    <Plus size={14} />
                    {t.newGroup}
                  </button>
                )}
                {api && (
                  <IconButton
                    icon={Plus}
                    label={t.newContact}
                    className="hidden max-lg:inline-grid"
                    onClick={() => setEditor({ card: null, initial: emptyCard })}
                  />
                )}
              </div>
            </header>
            {section === 'mine' && doubles.length > 0 && !query.trim() && (
              <div className="border-line bg-canvas-muted flex items-center justify-between gap-3 border-b px-4 py-2 text-sm">
                <span>
                  {plural(
                    doubles.reduce((n, group) => n + group.length, 0),
                    t.duplicateContacts,
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={importing}
                  onClick={() => void mergeDuplicates()}
                >
                  {t.mergeDuplicates}
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {failed ? (
                <p className="text-fg-danger p-4 text-sm" role="alert">
                  {own ? t.contactsUnavailable : t.directoryUnavailable}
                </p>
              ) : loading ? null : entries.length === 0 ? (
                <p className="text-fg-muted p-4 text-sm">{query.trim() ? t.noContactMatch : t.noContacts}</p>
              ) : (
                <ul aria-label={title} className="m-0 list-none p-1.5">
                  {entries.map((entry) => {
                    const { name, email, sub } = lineOf(entry);
                    const current = selected?.section === section && selected.id === entry.id;
                    return (
                      <li key={entry.id}>
                        <button
                          type="button"
                          aria-current={current ? 'true' : undefined}
                          className={cx(
                            'flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors',
                            current ? 'bg-accent-muted' : 'hover:bg-hover',
                          )}
                          onClick={() => setSelected({ section, id: entry.id })}
                        >
                          <Portrait
                            contact={{ name, email }}
                            photo={'photo' in entry ? entry.photo : undefined}
                            size={34}
                          />
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate font-medium">{name}</span>
                            {sub && <span className="text-fg-muted truncate text-sm">{sub}</span>}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {section === 'mine' && people.length > 0 && (
              <p className="border-line text-fg-muted border-t px-4 py-2 text-xs">
                {plural(people.length, t.contactsCount)}
              </p>
            )}
          </section>

          <section className={cx('min-h-0 overflow-y-auto', !selected && 'max-lg:hidden')}>
            {openCard?.kind === 'group' ? (
              <GroupDetails
                key={openCard.id}
                group={openCard}
                members={people.filter((c) => openCard.members?.includes(c.id))}
                onBack={() => setSelected(null)}
                onWrite={onWrite}
                onOpenCard={(card) => {
                  setSection('mine');
                  setSelected({ section: 'mine', id: card.id });
                }}
                onEdit={() => setGroupEditor({ card: openCard })}
                onDelete={() => remove(openCard)}
              />
            ) : openCard ? (
              <CardDetails
                key={openCard.id}
                card={openCard}
                onBack={() => setSelected(null)}
                onWrite={onWrite}
                onEdit={() => setEditor({ card: openCard, initial: openCard })}
                onDelete={() => remove(openCard)}
              />
            ) : openEntry ? (
              <EntryDetails
                key={openEntry.id}
                entry={openEntry}
                card={cardWith(openEntry.email)}
                onBack={() => setSelected(null)}
                onWrite={onWrite}
                onAdd={api ? () => setEditor({ card: null, initial: entryCard(openEntry) }) : null}
                onOpenCard={(card) => {
                  setSection('mine');
                  setSelected({ section: 'mine', id: card.id });
                }}
              />
            ) : (
              <p className="text-fg-muted grid h-full place-items-center p-6 text-sm max-lg:hidden">{t.pickContact}</p>
            )}
          </section>
        </div>
      </main>
      {editor && (
        <ContactDialog
          initial={editor.initial}
          editing={editor.card !== null}
          onSave={save}
          onClose={() => setEditor(null)}
        />
      )}
      {groupEditor && (
        <GroupDialog
          initial={{ name: groupEditor.card?.givenName ?? '', members: groupEditor.card?.members ?? [] }}
          editing={groupEditor.card !== null}
          cards={people}
          onSave={saveGroup}
          onClose={() => setGroupEditor(null)}
        />
      )}
      {notice && <Toast text={notice} onDismiss={dismiss} />}
    </div>
  );
}

/** A person or mailbox of the directory, as a card would hold it (to search, or to add to the person's). */
function entryCard(entry: DirectoryEntry): ContactCard {
  const [givenName, ...rest] = entry.name.split(' ');
  return {
    id: entry.id,
    givenName,
    surname: rest.join(' '),
    name: entry.name,
    emails: [entry.email],
    phones: [],
    organization: '',
    title: '',
    note: '',
  };
}

/** What a line of the list shows: a name, and below it what tells them apart. */
function lineOf(entry: ContactCard | DirectoryEntry): { name: string; email: string; sub: string } {
  if ('emails' in entry) {
    const work = [entry.title, entry.organization].filter(Boolean).join(' · ');
    const email = entry.emails[0] ?? '';
    return { name: entry.name, email: email || entry.name, sub: work || (email !== entry.name ? email : '') };
  }
  return { name: entry.name, email: entry.email, sub: entry.email };
}

/** A card's photo when it has one, its initials otherwise. */
function Portrait({ contact, photo, size }: { contact: Contact; photo?: string; size: number }) {
  if (!photo) {
    return <Avatar contact={contact} size={size} />;
  }
  return (
    <img
      src={photo}
      alt=""
      width={size}
      height={size}
      className="flex-none rounded-full object-cover"
      style={{ width: size, height: size }}
    />
  );
}

function Header({
  contact,
  photo,
  sub,
  onBack,
}: {
  contact: Contact;
  photo?: string;
  sub?: string;
  onBack: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <IconButton icon={ArrowLeft} label={t.backToList} className="mb-2 hidden max-lg:inline-grid" onClick={onBack} />
      <div className="flex items-center gap-4">
        <Portrait contact={contact} photo={photo} size={64} />
        <div className="min-w-0">
          <h2 className="m-0 text-2xl font-semibold tracking-[-0.02em] wrap-anywhere">{contact.name}</h2>
          {sub && <p className="text-fg-muted mt-0.5">{sub}</p>}
        </div>
      </div>
    </>
  );
}

function Row({ icon: Icon, label, children }: { icon: typeof Mail; label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-4">
      <Icon size={18} strokeWidth={1.75} className="text-fg-muted mt-0.5" aria-label={label} role="img" />
      <div className="flex min-w-0 flex-col gap-1">{children}</div>
    </div>
  );
}

function CardDetails({
  card,
  onBack,
  onWrite,
  onEdit,
  onDelete,
}: {
  card: ContactCard;
  onBack: () => void;
  onWrite: (to: Contact) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const work = [card.title, card.organization].filter(Boolean).join(' · ');
  const first = card.emails[0];
  return (
    <article aria-label={card.name} className="flex max-w-2xl flex-col gap-6 p-6 max-lg:p-4">
      <Header contact={{ name: card.name, email: first ?? card.name }} photo={card.photo} sub={work} onBack={onBack} />
      <div className="flex flex-wrap gap-2">
        {first && (
          <button type="button" className="btn btn-primary" onClick={() => onWrite({ name: card.name, email: first })}>
            <Mail size={16} />
            {t.writeTo}
          </button>
        )}
        <button type="button" className="btn btn-secondary" onClick={onEdit}>
          {t.editContactAction}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => setConfirming(true)}>
          {t.deleteContact}
        </button>
      </div>
      {confirming && (
        <div role="alert" className="bg-danger-muted flex flex-col gap-3 rounded-md p-3 text-sm">
          <p>{t.deleteContactConfirm(card.name)}</p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={() => setConfirming(false)}>
              {t.cancel}
            </button>
            <button type="button" className={DANGER} onClick={onDelete}>
              {t.deleteContact}
            </button>
          </div>
        </div>
      )}
      <div className="flex flex-col gap-4 text-[15px]">
        {card.emails.length > 0 && (
          <Row icon={Mail} label={t.contactEmails}>
            {card.emails.map((email) => (
              <button
                key={email}
                type="button"
                className="text-fg-accent self-start text-left wrap-anywhere hover:underline"
                title={t.writeToAddress(email)}
                onClick={() => onWrite({ name: card.name, email })}
              >
                {email}
              </button>
            ))}
          </Row>
        )}
        {card.phones.length > 0 && (
          <Row icon={Phone} label={t.contactPhones}>
            {card.phones.map((phone) => (
              <a
                key={phone}
                href={`tel:${phone.replace(/[^\d+]/g, '')}`}
                className="text-fg-accent self-start hover:underline"
                title={t.callNumber(phone)}
              >
                {phone}
              </a>
            ))}
          </Row>
        )}
        {card.note && <p className="border-line border-t pt-4 whitespace-pre-wrap">{card.note}</p>}
      </div>
    </article>
  );
}

/** A group of the person's: who is in it, a message to them all. */
function GroupDetails({
  group,
  members,
  onBack,
  onWrite,
  onOpenCard,
  onEdit,
  onDelete,
}: {
  group: ContactCard;
  members: ContactCard[];
  onBack: () => void;
  onWrite: (to: Contact[]) => void;
  onOpenCard: (card: ContactCard) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const reachable = members.flatMap((card) => (card.emails[0] ? [{ name: card.name, email: card.emails[0] }] : []));
  return (
    <article aria-label={group.name} className="flex max-w-2xl flex-col gap-6 p-6 max-lg:p-4">
      <Header contact={{ name: group.name, email: group.name }} sub={t.groupMembers(members.length)} onBack={onBack} />
      <div className="flex flex-wrap gap-2">
        {reachable.length > 0 && (
          <button type="button" className="btn btn-primary" onClick={() => onWrite(reachable)}>
            <Mail size={16} />
            {t.writeToGroup}
          </button>
        )}
        <button type="button" className="btn btn-secondary" onClick={onEdit}>
          {t.editGroup}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => setConfirming(true)}>
          {t.deleteGroup}
        </button>
      </div>
      {confirming && (
        <div role="alert" className="bg-danger-muted flex flex-col gap-3 rounded-md p-3 text-sm">
          <p>{t.deleteGroupConfirm(group.name)}</p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={() => setConfirming(false)}>
              {t.cancel}
            </button>
            <button type="button" className={DANGER} onClick={onDelete}>
              {t.deleteGroup}
            </button>
          </div>
        </div>
      )}
      {members.length === 0 ? (
        <p className="text-fg-muted text-sm">{t.noGroupMembers}</p>
      ) : (
        <ul aria-label={t.groupMembers(members.length)} className="m-0 flex list-none flex-col gap-1 p-0">
          {members.map((card) => (
            <li key={card.id}>
              <button
                type="button"
                className="hover:bg-hover flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left"
                onClick={() => onOpenCard(card)}
              >
                <Portrait
                  contact={{ name: card.name, email: card.emails[0] ?? card.name }}
                  photo={card.photo}
                  size={30}
                />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{card.name}</span>
                  {card.emails[0] && <span className="text-fg-muted truncate text-sm">{card.emails[0]}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function EntryDetails({
  entry,
  card,
  onBack,
  onWrite,
  onAdd,
  onOpenCard,
}: {
  entry: DirectoryEntry;
  /** The person's own card with this address, if they keep one. */
  card: ContactCard | undefined;
  onBack: () => void;
  onWrite: (to: Contact) => void;
  /** Absent when the server keeps no contacts. */
  onAdd: (() => void) | null;
  onOpenCard: (card: ContactCard) => void;
}) {
  const { t } = useI18n();
  return (
    <article aria-label={entry.name} className="flex max-w-2xl flex-col gap-6 p-6 max-lg:p-4">
      <Header contact={entry} sub={entry.email} onBack={onBack} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={() => onWrite(entry)}>
          <Mail size={16} />
          {t.writeTo}
        </button>
        {card ? (
          <button type="button" className="btn btn-secondary" onClick={() => onOpenCard(card)}>
            {t.inContacts}
          </button>
        ) : (
          onAdd && (
            <button type="button" className="btn btn-secondary" onClick={onAdd}>
              <Plus size={16} />
              {t.addToContacts}
            </button>
          )
        )}
      </div>
    </article>
  );
}

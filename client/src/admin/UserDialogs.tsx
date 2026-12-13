import { Check, Copy, RefreshCw } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { USERNAME } from '../addresses';
import { useMailOffered } from '../apps';
import { Avatar } from '../components/Avatar';
import { DelegationEditor } from '../components/DelegationEditor';
import { Modal, ModalHeader } from '../components/Modal';
import { stripAccents } from '../format';
import { useI18n } from '../i18n';
import type { AdminApi } from '../mail/source';
import type { AdminDirectory, AdminUser } from '../types';
import { AliasEditor, takenElsewhere } from './Aliases';
import { DepartureDialog, DepartureSection } from './Departure';
import { useChange } from './queries';
import { LimitSelect, StorageUsage } from './Storage';

export const fullName = (user: Pick<AdminUser, 'firstName' | 'lastName' | 'username'>) =>
  [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username;

/** The backend's own rule: the username is the address's local part. */
const MIN_PASSWORD = 8;

/** Easy to read out or type: no 0/O, 1/l/I. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generatePassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return chars.match(/.{4}/g)?.join('-') ?? chars;
}

/** "Léa Martin" → "lea.martin". */
const usernameFrom = (first: string, last: string) =>
  [first, last]
    .map((part) =>
      stripAccents(part)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter(Boolean)
    .join('.');

export const INPUT =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis aria-invalid:border-danger-emphasis h-[38px] min-w-0 rounded-md border px-3';

type FieldProps = { id: string; 'aria-describedby'?: string; 'aria-invalid': boolean };

/** A labelled control with its hint, or its error in the hint's place. */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: (props: FieldProps) => ReactNode;
}) {
  const id = useId();
  const noteId = `${id}-note`;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children({ id, 'aria-describedby': error || hint ? noteId : undefined, 'aria-invalid': Boolean(error) })}
      {error ? (
        <span id={noteId} className="text-fg-danger text-xs">
          {error}
        </span>
      ) : (
        hint && (
          <span id={noteId} className="text-fg-muted text-xs">
            {hint}
          </span>
        )
      )}
    </div>
  );
}

function PasswordInput({
  value,
  onChange,
  ...aria
}: {
  value: string;
  onChange: (value: string) => void;
} & FieldProps) {
  const { t } = useI18n();
  return (
    <span className="flex gap-2">
      <input
        {...aria}
        className={`${INPUT} flex-1 font-mono`}
        value={value}
        autoComplete="new-password"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      <button type="button" className="btn btn-secondary" onClick={() => onChange(generatePassword())}>
        <RefreshCw size={14} />
        {t.adminGenerate}
      </button>
    </span>
  );
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setCopied(true),
          (error) => console.warn('Copy failed', error),
        )
      }
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {copied ? t.adminCopied : t.adminCopy}
    </button>
  );
}

export function Alert({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="bg-danger-muted text-fg-danger m-0 rounded-md px-3 py-2 text-sm">
      {children}
    </p>
  );
}

/** Adds a person: their address follows the username, their password is temporary. */
export function CreateUserDialog({
  admin,
  directory,
  onClose,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange();
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  // Follows the names until typed in.
  const [typed, setTyped] = useState<string | null>(null);
  const [password, setPassword] = useState(generatePassword);
  const [tried, setTried] = useState(false);
  const [created, setCreated] = useState<{ address: string; password: string } | null>(null);

  const username = (typed ?? usernameFrom(firstName, lastName)).trim().toLowerCase();
  const address = `${username || '…'}@${directory.domain}`;
  const usernameError =
    username === ''
      ? tried
        ? t.adminUsernameInvalid
        : null
      : !USERNAME.test(username)
        ? t.adminUsernameInvalid
        : directory.users.some((u) => u.username === username)
          ? t.adminUsernameTaken
          : null;
  const passwordError = password.length < MIN_PASSWORD && (tried || password !== '') ? t.adminPasswordTooShort : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!username || usernameError || password.length < MIN_PASSWORD) {
      return;
    }
    const done = await run(() => admin.createUser({ username, firstName, lastName, password }));
    if (!done) {
      return;
    }
    setCreated({ address: `${username}@${directory.domain}`, password });
  };

  const again = () => {
    setFirstName('');
    setLastName('');
    setTyped(null);
    setPassword(generatePassword());
    setTried(false);
    setCreated(null);
  };

  return (
    <Modal label={t.adminAddUser} onClose={onClose}>
      <ModalHeader title={created ? t.adminCreated : t.adminAddUser} onClose={onClose} />
      {created ? (
        <div className="flex flex-col gap-4 p-6 pt-3">
          <p role="status" className="m-0">
            {t.adminCreatedHint(created.address)}
          </p>
          <div className="bg-canvas-muted flex items-center gap-3 rounded-md px-3 py-2">
            <span className="flex flex-1 flex-col">
              <span className="text-fg-muted text-xs">{t.adminTempPassword}</span>
              <code className="font-mono text-base">{created.password}</code>
            </span>
            <CopyButton text={created.password} />
          </div>
          <p className="text-fg-muted m-0 text-xs">{t.adminTempPasswordHint}</p>
          <footer className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={again}>
              {t.adminAddAnother}
            </button>
            <button type="button" className="btn btn-primary" data-autofocus onClick={onClose}>
              {t.adminDone}
            </button>
          </footer>
        </div>
      ) : (
        <form className="flex flex-col gap-4 p-6 pt-3" noValidate onSubmit={submit}>
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Field label={t.adminFirstName}>
              {(aria) => (
                <input
                  {...aria}
                  className={INPUT}
                  value={firstName}
                  maxLength={80}
                  autoComplete="off"
                  data-autofocus
                  onChange={(e) => setFirstName(e.target.value)}
                />
              )}
            </Field>
            <Field label={t.adminLastName}>
              {(aria) => (
                <input
                  {...aria}
                  className={INPUT}
                  value={lastName}
                  maxLength={80}
                  autoComplete="off"
                  onChange={(e) => setLastName(e.target.value)}
                />
              )}
            </Field>
          </div>
          <Field label={t.adminUsername} hint={t.adminAddressWillBe(address)} error={usernameError}>
            {(aria) => (
              <input
                {...aria}
                className={INPUT}
                value={username}
                maxLength={64}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setTyped(e.target.value)}
              />
            )}
          </Field>
          <Field label={t.adminTempPassword} hint={t.adminTempPasswordHint} error={passwordError}>
            {(aria) => <PasswordInput {...aria} value={password} onChange={setPassword} />}
          </Field>
          {error && <Alert>{error}</Alert>}
          <footer className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              {t.cancel}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {t.adminCreate}
            </button>
          </footer>
        </form>
      )}
    </Modal>
  );
}

export const SECTION = 'flex flex-col gap-2 border-t border-line px-6 py-4';
export const SECTION_TITLE = 'm-0 text-sm font-semibold';

/** One person: their access, their groups, a new temporary password. Each change applies at once. */
export function UserDialog({
  admin,
  directory,
  user,
  onClose,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  user: AdminUser;
  onClose: () => void;
}) {
  const { t } = useI18n();
  /** Without mail, no mailbox: no addresses, delegates, storage or departure to manage. */
  const mail = useMailOffered();
  const access = useChange();
  const groups = useChange();
  const reset = useChange();
  const delegation = useChange();
  const [password, setPassword] = useState(generatePassword);
  const [passwordSet, setPasswordSet] = useState(false);
  const self = user.id === directory.you;
  /** The departure dialog, over this page. */
  const [preparing, setPreparing] = useState(false);
  const name = fullName(user);
  const groupsId = useId();

  const toggleAccess = () =>
    access.run(async () => {
      await admin.setEnabled(user.id, !user.enabled);
    });

  const toggleGroup = (groupId: string, member: boolean) =>
    groups.run(async () => {
      await admin.setMember(groupId, user.id, member);
    });

  const submitPassword = async (e: FormEvent) => {
    e.preventDefault();
    setPasswordSet(false);
    if (password.length < MIN_PASSWORD) {
      return;
    }
    if (await reset.run(() => admin.resetPassword(user.id, password))) {
      setPasswordSet(true);
    }
  };

  return (
    <Modal label={t.adminManage(name)} onClose={onClose}>
      <ModalHeader title={name} onClose={onClose} />
      <div className="min-h-0 overflow-y-auto">
        <div className="flex items-center gap-3 px-6 pt-2 pb-4">
          <Avatar contact={{ name, email: user.username }} size={40} />
          <div className="flex min-w-0 flex-col">
            <span className="truncate">{`${user.username}@${directory.domain}`}</span>
            <span className={user.enabled ? 'text-fg-accent text-xs font-medium' : 'text-fg-muted text-xs font-medium'}>
              {user.departure ? t.adminLeft : user.enabled ? t.adminActive : t.adminDisabled}
            </span>
          </div>
        </div>

        {mail && (
          <section className={SECTION} aria-labelledby={`${groupsId}-addresses`}>
            <h3 id={`${groupsId}-addresses`} className={SECTION_TITLE}>
              {t.adminAddresses}
            </h3>
            <p className="text-fg-muted m-0 text-sm">{user.storage ? t.adminAddressesHint : t.adminNoMailboxHint}</p>
            {user.storage && (
              <AliasEditor
                admin={admin}
                id={user.id}
                address={`${user.username}@${directory.domain}`}
                aliases={user.aliases}
                domains={directory.domains}
                others={takenElsewhere(directory, user.id)}
              />
            )}
          </section>
        )}

        <section className={SECTION} aria-labelledby={`${groupsId}-access`}>
          <h3 id={`${groupsId}-access`} className={SECTION_TITLE}>
            {t.adminAccess}
          </h3>
          <p className="text-fg-muted m-0 text-sm">
            {self
              ? t.adminSelfHint
              : !user.enabled
                ? t.adminEnableHint
                : mail
                  ? t.adminDisableHint
                  : t.adminDisableHintWithoutMail}
          </p>
          {/* Someone who left comes back by cancelling the departure, below. */}
          <div hidden={Boolean(user.departure)}>
            <button
              type="button"
              className={user.enabled ? 'btn btn-secondary text-fg-danger' : 'btn btn-primary'}
              disabled={access.busy || (self && user.enabled)}
              onClick={toggleAccess}
            >
              {user.enabled ? t.adminDisable : t.adminEnable}
            </button>
          </div>
          {access.error && <Alert>{access.error}</Alert>}
        </section>

        <section className={SECTION} aria-labelledby={`${groupsId}-groups`}>
          <h3 id={`${groupsId}-groups`} className={SECTION_TITLE}>
            {t.adminGroups}
          </h3>
          <p className="text-fg-muted m-0 text-sm">{mail ? t.adminGroupsHint : t.adminGroupsHintWithoutMail}</p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {directory.groups.map((group) => {
              const member = user.groups.includes(group.id);
              return (
                <li key={group.id}>
                  <label className="hover:bg-canvas-muted flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5">
                    <input
                      type="checkbox"
                      className="accent-accent-emphasis size-4"
                      checked={member}
                      disabled={groups.busy}
                      onChange={() => toggleGroup(group.id, !member)}
                    />
                    <span className="flex min-w-0 flex-col">
                      <span>{group.name}</span>
                      {mail && group.address && <span className="text-fg-muted truncate text-xs">{group.address}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {groups.error && <Alert>{groups.error}</Alert>}
        </section>

        {mail && (
          <section className={SECTION} aria-labelledby={`${groupsId}-delegation`}>
            <h3 id={`${groupsId}-delegation`} className={SECTION_TITLE}>
              {t.delegation}
            </h3>
            <p className="text-fg-muted m-0 text-sm">{t.delegationHint(name)}</p>
            <DelegationEditor
              colleagues={directory.users
                .filter((u) => u.id !== user.id && u.enabled)
                .map(({ id, username, firstName, lastName }) => ({ id, username, firstName, lastName }))}
              delegates={user.delegates}
              busy={delegation.busy}
              error={delegation.error}
              onChange={(next) => delegation.run(() => admin.setDelegates(user.id, next))}
            />
          </section>
        )}

        {mail && (
          <section className={SECTION} aria-labelledby={`${groupsId}-storage`}>
            <h3 id={`${groupsId}-storage`} className={SECTION_TITLE}>
              {t.adminStorage}
            </h3>
            <StorageUsage storage={user.storage} />
            <p className="text-fg-muted m-0 text-sm">{user.storage ? t.adminStorageHint : t.adminNoMailboxHint}</p>
            {user.storage && (
              <div className="flex items-center gap-3">
                <span className="text-sm font-medium">{t.adminStorageLimit}</span>
                <LimitSelect admin={admin} id={user.id} name={name} storage={user.storage} />
              </div>
            )}
          </section>
        )}

        <section className={SECTION} aria-labelledby={`${groupsId}-password`}>
          <h3 id={`${groupsId}-password`} className={SECTION_TITLE}>
            {t.adminPassword}
          </h3>
          <form className="flex flex-col gap-2" noValidate onSubmit={submitPassword}>
            <Field
              label={t.adminTempPassword}
              hint={t.adminTempPasswordHint}
              error={password.length < MIN_PASSWORD ? t.adminPasswordTooShort : null}
            >
              {(aria) => (
                <span className="flex gap-2 max-sm:flex-col">
                  <span className="flex-1">
                    <PasswordInput {...aria} value={password} onChange={setPassword} />
                  </span>
                  <button type="submit" className="btn btn-primary" disabled={reset.busy}>
                    {t.adminSetPassword}
                  </button>
                </span>
              )}
            </Field>
            {passwordSet && (
              <div role="status" className="flex items-center gap-3 text-sm">
                <span className="flex-1">{t.adminPasswordSet}</span>
                <CopyButton text={password} />
              </div>
            )}
            {reset.error && <Alert>{reset.error}</Alert>}
          </form>
        </section>
        {mail && !self && (
          <DepartureSection admin={admin} directory={directory} user={user} onPrepare={() => setPreparing(true)} />
        )}
      </div>
      <footer className="border-line flex justify-end border-t px-6 py-3">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          {t.adminDone}
        </button>
      </footer>
      {preparing && (
        <DepartureDialog admin={admin} directory={directory} user={user} onClose={() => setPreparing(false)} />
      )}
    </Modal>
  );
}

import { Trash2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { USERNAME } from '../addresses';
import { useMailOffered } from '../apps';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import type { AdminDirectory, AdminGroup } from '../types';
import { AliasEditor, takenElsewhere } from './Aliases';
import { failureText, useChange } from './queries';
import { LimitSelect, StorageUsage } from './Storage';
import { Alert, Field, INPUT, SECTION, SECTION_TITLE } from './UserDialogs';

/** A group taken by someone else says so in a group's words. */
const groupFailure = (t: Messages, error: unknown) =>
  error instanceof AdminError && error.refusal === 'taken' ? t.adminGroupTaken : failureText(t, error);

/** Adds a group: its name is its shared mailbox's address. Members are added from each person's page. */
export function CreateGroupDialog({
  admin,
  directory,
  onClose,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const mail = useMailOffered();
  const { busy, error, run } = useChange(groupFailure);
  const [typed, setTyped] = useState('');
  const [tried, setTried] = useState(false);

  const name = typed.trim().toLowerCase();
  const nameError =
    name === ''
      ? tried
        ? t.adminUsernameInvalid
        : null
      : !USERNAME.test(name)
        ? t.adminUsernameInvalid
        : directory.groups.some((g) => g.name.toLowerCase() === name) ||
            directory.users.some((u) => u.username === name)
          ? t.adminGroupTaken
          : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!name || nameError) {
      return;
    }
    if (await run(() => admin.createGroup(name))) {
      onClose();
    }
  };

  return (
    <Modal label={t.adminAddGroup} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={t.adminAddGroup} onClose={onClose} />
      <form className="flex flex-col gap-4 p-6 pt-3" noValidate onSubmit={submit}>
        <Field
          label={t.adminGroupName}
          hint={mail ? t.adminGroupAddressWillBe(`${name || '…'}@${directory.domain}`) : undefined}
          error={nameError}
        >
          {(aria) => (
            <input
              {...aria}
              className={INPUT}
              value={typed}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              data-autofocus
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
        </Field>
        <p className="text-fg-muted m-0 text-sm">{mail ? t.adminGroupHint : t.adminGroupHintWithoutMail}</p>
        {error && <Alert>{error}</Alert>}
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

/** Asks before a group goes: its members lose the mailbox, which the mail server keeps. */
export function DeleteGroupDialog({
  admin,
  group,
  onClose,
}: {
  admin: AdminApi;
  group: AdminGroup;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange();
  const mail = useMailOffered();
  const title = t.adminDeleteGroup(group.name);

  const confirm = async () => {
    if (await run(() => admin.deleteGroup(group.id))) {
      onClose();
    }
  };

  return (
    <Modal label={title} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <div className="flex flex-col gap-3 p-6 pt-3">
        {mail && group.address && <p className="m-0">{t.adminDeleteGroupMembers(group.address)}</p>}
        {mail && <p className="text-fg-muted m-0 text-sm">{t.adminDeleteGroupKept}</p>}
        {error && <Alert>{error}</Alert>}
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" data-autofocus onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn bg-danger-emphasis text-canvas hover:opacity-90"
            disabled={busy}
            onClick={confirm}
          >
            {t.adminDelete}
          </button>
        </footer>
      </div>
    </Modal>
  );
}

/** One group: its addresses and its mailbox's storage; deleting it asks first. */
export function GroupDialog({
  admin,
  directory,
  group,
  onDelete,
  onClose,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  group: AdminGroup;
  onDelete: () => void;
  onClose: () => void;
}) {
  const { t, plural } = useI18n();
  const id = useId();
  /** Without mail, a group has no mailbox: no addresses or storage. */
  const mail = useMailOffered();
  return (
    <Modal label={t.adminManage(group.name)} onClose={onClose}>
      <ModalHeader title={group.name} onClose={onClose} />
      <div className="min-h-0 overflow-y-auto">
        <p className="text-fg-muted m-0 px-6 pt-1 pb-4 text-sm">{plural(group.members, t.adminMemberCount)}</p>
        {mail && (
          <section className={SECTION} aria-labelledby={`${id}-addresses`}>
            <h3 id={`${id}-addresses`} className={SECTION_TITLE}>
              {t.adminAddresses}
            </h3>
            {group.address && group.storage ? (
              <>
                <p className="text-fg-muted m-0 text-sm">{t.adminAddressesHint}</p>
                <AliasEditor
                  admin={admin}
                  id={group.id}
                  address={group.address}
                  aliases={group.aliases}
                  domains={directory.domains}
                  others={takenElsewhere(directory, group.id)}
                />
              </>
            ) : (
              <p className="text-fg-muted m-0 text-sm">{group.address ? t.adminNoMailboxHint : t.adminNoAddress}</p>
            )}
          </section>
        )}
        {mail && (
          <section className={SECTION} aria-labelledby={`${id}-storage`}>
            <h3 id={`${id}-storage`} className={SECTION_TITLE}>
              {t.adminStorage}
            </h3>
            <StorageUsage storage={group.storage} />
            {group.storage && (
              <>
                <p className="text-fg-muted m-0 text-sm">{t.adminStorageHint}</p>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-medium">{t.adminStorageLimit}</span>
                  <LimitSelect admin={admin} id={group.id} name={group.name} storage={group.storage} />
                </div>
              </>
            )}
          </section>
        )}
      </div>
      <footer className="border-line flex items-center justify-between gap-2 border-t px-6 py-3">
        <button type="button" className="btn btn-secondary text-fg-danger" onClick={onDelete}>
          <Trash2 size={16} />
          {t.adminDeleteGroupShort}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          {t.adminDone}
        </button>
      </footer>
    </Modal>
  );
}

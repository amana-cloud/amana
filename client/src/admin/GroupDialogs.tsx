import { type FormEvent, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import type { AdminDirectory, AdminGroup } from '../types';
import { Alert, Field, failureText, INPUT, USERNAME, useChange } from './UserDialogs';

/** A group taken by someone else says so in a group's words. */
const groupFailure = (t: Messages, error: unknown) =>
  error instanceof AdminError && error.refusal === 'taken' ? t.adminGroupTaken : failureText(t, error);

/** Adds a group: its name is its shared mailbox's address. Members are added from each person's page. */
export function CreateGroupDialog({
  admin,
  directory,
  onChanged,
  onClose,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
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
    if (!name || nameError) return;
    if (await run(() => admin.createGroup(name))) {
      await onChanged();
      onClose();
    }
  };

  return (
    <Modal label={t.adminAddGroup} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={t.adminAddGroup} onClose={onClose} />
      <form className="flex flex-col gap-4 p-6 pt-3" noValidate onSubmit={submit}>
        <Field
          label={t.adminGroupName}
          hint={t.adminGroupAddressWillBe(`${name || '…'}@${directory.domain}`)}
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
        <p className="text-fg-muted m-0 text-sm">{t.adminGroupHint}</p>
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
  onChanged,
  onClose,
}: {
  admin: AdminApi;
  group: AdminGroup;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange();
  const title = t.adminDeleteGroup(group.name);

  const confirm = async () => {
    if (await run(() => admin.deleteGroup(group.id))) {
      await onChanged();
      onClose();
    }
  };

  return (
    <Modal label={title} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <div className="flex flex-col gap-3 p-6 pt-3">
        {group.address && <p className="m-0">{t.adminDeleteGroupMembers(group.address)}</p>}
        <p className="text-fg-muted m-0 text-sm">{t.adminDeleteGroupKept}</p>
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

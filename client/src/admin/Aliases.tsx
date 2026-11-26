import { X } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import { failureText, INPUT, USERNAME, useChange } from './UserDialogs';

const aliasFailure = (t: Messages, error: unknown) =>
  error instanceof AdminError && error.refusal === 'taken'
    ? t.adminAliasTaken
    : error instanceof AdminError && error.refusal === 'missing'
      ? t.adminNoMailboxHint
      : failureText(t, error);

/**
 * A mailbox's addresses: its own, then the others, each removable, and one to add. Each change
 * replaces the whole list on the mail server, then reads it back.
 */
export function AliasEditor({
  admin,
  id,
  address,
  aliases,
  domain,
  others,
  onChanged,
}: {
  admin: AdminApi;
  /** The user's or group's directory id. */
  id: string;
  /** The mailbox's own address. */
  address: string;
  aliases: string[];
  domain: string;
  /** Local parts already taken elsewhere: people, groups, other mailboxes' aliases. */
  others: string[];
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange(aliasFailure);
  const [typed, setTyped] = useState('');
  const inputId = useId();
  const suffix = `@${domain}`;

  const local = typed.trim().toLowerCase().replace(suffix, '');
  const own = [address, ...aliases].map((a) => a.replace(suffix, ''));
  const typedError =
    local === ''
      ? null
      : !USERNAME.test(local)
        ? t.adminUsernameInvalid
        : own.includes(local) || others.includes(local)
          ? t.adminAliasTaken
          : null;

  const save = (next: string[]) =>
    run(async () => {
      await admin.setAliases(id, next);
      await onChanged();
    });

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!local || typedError) return;
    if (await save([...aliases, `${local}${suffix}`])) setTyped('');
  };

  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        <li className="flex min-h-8 items-center gap-2">
          <span className="truncate">{address}</span>
          <span className="bg-canvas-muted text-fg-muted rounded-full px-2 py-0.5 text-xs">{t.adminMainAddress}</span>
        </li>
        {aliases.map((alias) => (
          <li key={alias} className="flex min-h-8 items-center gap-2">
            <span className="truncate">{alias}</span>
            <button
              type="button"
              className="icon-btn size-7"
              aria-label={t.adminRemoveAlias(alias)}
              title={t.adminRemoveAlias(alias)}
              disabled={busy}
              onClick={() => save(aliases.filter((a) => a !== alias))}
            >
              <X size={14} />
            </button>
          </li>
        ))}
      </ul>
      <form className="flex flex-col gap-1" noValidate onSubmit={add}>
        <label htmlFor={inputId} className="text-sm font-medium">
          {t.adminNewAlias}
        </label>
        <span className="flex gap-2">
          <span className="relative flex flex-1">
            <input
              id={inputId}
              className={`${INPUT} flex-1 pr-28`}
              value={typed}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(typedError)}
              onChange={(e) => setTyped(e.target.value)}
            />
            <span className="text-fg-muted pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-sm">
              {suffix}
            </span>
          </span>
          <button type="submit" className="btn btn-secondary" disabled={busy || !local || Boolean(typedError)}>
            {t.adminAddAlias}
          </button>
        </span>
        {(typedError || error) && (
          <span role="alert" className="text-fg-danger text-xs">
            {typedError ?? error}
          </span>
        )}
      </form>
    </div>
  );
}

/** Local parts no other mailbox may take: every person, group and alias but `id`'s own. */
export function takenElsewhere(
  directory: {
    users: { id: string; username: string; aliases: string[] }[];
    groups: { id: string; name: string; aliases: string[] }[];
    domain: string;
  },
  id: string,
): string[] {
  const suffix = `@${directory.domain}`;
  const entries = [...directory.users.map((u) => ({ ...u, name: u.username })), ...directory.groups];
  return entries.flatMap((entry) => [
    entry.name.toLowerCase(),
    ...(entry.id === id ? [] : entry.aliases.map((a) => a.replace(suffix, ''))),
  ]);
}

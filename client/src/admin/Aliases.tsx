import { X } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { USERNAME } from '../addresses';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import { failureText, useChange } from './queries';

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
  domains,
  others,
}: {
  admin: AdminApi;
  /** The user's or group's directory id. */
  id: string;
  /** The mailbox's own address. */
  address: string;
  aliases: string[];
  /** The domains an alias may use, the main one first. */
  domains: string[];
  /** Addresses already taken elsewhere: people, groups, other mailboxes' aliases. */
  others: string[];
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange(aliasFailure);
  const [typed, setTyped] = useState('');
  const [domain, setDomain] = useState(domains[0] ?? '');
  const inputId = useId();
  const suffix = `@${domain}`;

  const local = typed.trim().toLowerCase().replace(suffix, '');
  const wanted = `${local}${suffix}`;
  const typedError =
    local === ''
      ? null
      : !USERNAME.test(local)
        ? t.adminUsernameInvalid
        : [address, ...aliases, ...others].includes(wanted)
          ? t.adminAliasTaken
          : null;

  const save = (next: string[]) =>
    run(async () => {
      await admin.setAliases(id, next);
    });

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!local || typedError) {
      return;
    }
    if (await save([...aliases, wanted])) {
      setTyped('');
    }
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
          <span className="border-line-emphasis focus-within:border-accent-emphasis flex min-w-0 flex-1 items-center rounded-md border">
            <input
              id={inputId}
              className="h-[36px] min-w-0 flex-1 rounded-md bg-transparent px-3 outline-none"
              value={typed}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(typedError)}
              onChange={(e) => setTyped(e.target.value)}
            />
            {domains.length > 1 ? (
              <select
                className="text-fg-muted h-[36px] max-w-48 border-0 bg-transparent pr-2 text-sm"
                aria-label={t.adminAliasDomain}
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              >
                {domains.map((d) => (
                  <option key={d} value={d}>
                    @{d}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-fg-muted pr-3 text-sm">{suffix}</span>
            )}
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

/** Addresses no other mailbox may take: every person's and group's own, and the aliases of all but `id`. */
export function takenElsewhere(
  directory: {
    users: { id: string; username: string; aliases: string[] }[];
    groups: { id: string; name: string; aliases: string[] }[];
    domain: string;
  },
  id: string,
): string[] {
  const entries = [...directory.users.map((u) => ({ ...u, name: u.username })), ...directory.groups];
  return entries.flatMap((entry) => [
    `${entry.name.toLowerCase()}@${directory.domain}`,
    ...(entry.id === id ? [] : entry.aliases),
  ]);
}

import { QueryClientProvider } from '@tanstack/react-query';
import { ArrowLeft, Globe, Plus, Search, ShieldCheck, Trash2, UserPlus, Users, UsersRound } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { IconButton } from '../components/IconButton';
import { Wordmark } from '../components/Logo';
import { cx } from '../cx';
import { stripAccents } from '../format';
import { useI18n } from '../i18n';
import { type AdminApi, ForbiddenError } from '../mail/source';
import type { AdminDirectory, AdminDomain, AdminGroup, AdminUser } from '../types';
import { CreateDomainDialog, DeleteDomainDialog, DomainDialog, DomainTable } from './Domains';
import { CreateGroupDialog, DeleteGroupDialog, GroupDialog } from './GroupDialogs';
import { createAdminQueryClient, useDirectory, useDomains } from './queries';
import type { AdminDialog, AdminRoute, AdminSection } from './route';
import { StorageUsage } from './Storage';
import { CreateUserDialog, fullName, UserDialog } from './UserDialogs';

interface Props {
  /** The organization's people and groups, through Amana's backend. */
  admin: AdminApi;
  /** Where the console is, from the address bar. */
  route: AdminRoute;
  /** Moves the console, as a new history entry or, with `replace`, in place of this one. */
  onNavigate: (route: AdminRoute, replace?: boolean) => void;
  onClose: () => void;
}

const normalize = (text: string) => stripAccents(text).toLowerCase();

/**
 * The organization's administration, over the mail: its own navigation, and a way back that keeps
 * the mail as it was. Loaded only when an admin opens it. People are added and managed in dialogs;
 * each change is read back from the directory (queries.ts).
 */
export default function AdminConsole(props: Props) {
  // Its own client: the administration's cache goes when it closes.
  const [client] = useState(createAdminQueryClient);
  return (
    <QueryClientProvider client={client}>
      <Console {...props} />
    </QueryClientProvider>
  );
}

function Console({ admin, route, onNavigate, onClose }: Props) {
  const { t, plural } = useI18n();
  const { section, dialog } = route;
  const listing = useDirectory(admin);
  const domainList = useDomains(admin);
  const domains = domainList.data ?? null;
  /** The domain about to be deleted, asked for here only. */
  const [deletingDomain, setDeletingDomain] = useState<string | null>(null);
  /** A domain just added: opened once it is listed, to publish its records. */
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    const domain = added && domains?.find((d) => d.name === added);
    if (!domain) {
      return;
    }
    setAdded(null);
    onNavigate({ section: 'domains', dialog: { kind: 'domain', id: domain.id } }, true);
  }, [added, domains, onNavigate]);
  const [query, setQuery] = useState('');
  /** The group about to be deleted: asked for here only, never from the address bar. */
  const [deleting, setDeleting] = useState<string | null>(null);
  const setSection = (next: AdminSection) => onNavigate({ section: next, dialog: null });
  const open = (next: AdminDialog) => onNavigate({ section, dialog: next });
  const closeDialog = () => onNavigate({ section, dialog: null }, true);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => headingRef.current?.focus(), []);

  const onKeyDown = (e: KeyboardEvent) => {
    // A dialog's Escape closes the dialog only.
    if (e.key !== 'Escape' || (e.target as Element).closest('dialog')) {
      return;
    }
    // Keep the mail's own Escape shortcut out of it.
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const directory = listing.data ?? null;
  const forbidden = listing.error instanceof ForbiddenError;
  const title = { users: t.adminUsers, groups: t.adminGroups, domains: t.adminDomains }[section];
  const count =
    section === 'domains'
      ? domains && plural(domains.length, t.adminDomainCount)
      : directory &&
        (section === 'users'
          ? plural(directory.users.length, t.adminUserCount)
          : plural(directory.groups.length, t.adminGroupCount));

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the console leaves it.
    <div
      className="bg-canvas fixed inset-0 z-40 grid grid-cols-[248px_minmax(0,1fr)] max-lg:grid-cols-1 max-lg:grid-rows-[auto_minmax(0,1fr)]"
      onKeyDown={onKeyDown}
    >
      <aside className="bg-sidebar text-sidebar-fg flex min-h-0 flex-col p-3 max-lg:flex-row max-lg:flex-wrap max-lg:items-center max-lg:gap-2">
        <Wordmark className="text-sidebar-fg-active mt-1 mb-1 h-10 px-2 max-lg:m-0" />
        <h1 className="text-sidebar-fg mb-5 flex items-center gap-2 px-2 text-sm font-medium max-lg:mb-0">
          <ShieldCheck size={15} strokeWidth={2} />
          {t.administration}
        </h1>
        <nav
          className="flex flex-1 flex-col gap-0.5 max-lg:order-last max-lg:w-full max-lg:flex-row"
          aria-label={t.adminSections}
        >
          <SectionButton
            active={section === 'users'}
            count={directory?.users.length}
            onClick={() => setSection('users')}
          >
            <Users size={18} strokeWidth={1.75} />
            {t.adminUsers}
          </SectionButton>
          <SectionButton
            active={section === 'groups'}
            count={directory?.groups.length}
            onClick={() => setSection('groups')}
          >
            <UsersRound size={18} strokeWidth={1.75} />
            {t.adminGroups}
          </SectionButton>
          <SectionButton active={section === 'domains'} count={domains?.length} onClick={() => setSection('domains')}>
            <Globe size={18} strokeWidth={1.75} />
            {t.adminDomains}
          </SectionButton>
        </nav>
        <button
          type="button"
          className="text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active flex h-9 items-center gap-2.5 rounded-md px-3 text-sm max-lg:ml-auto"
          onClick={onClose}
        >
          <ArrowLeft size={16} />
          {t.backToMail}
        </button>
      </aside>

      <main className="flex min-h-0 flex-col">
        <header className="border-line flex flex-wrap items-center gap-x-4 gap-y-3 border-b px-6 pt-5 pb-4 max-lg:px-4">
          <div className="flex items-baseline gap-2">
            <h2 ref={headingRef} tabIndex={-1} className="text-xl font-semibold tracking-[-0.01em] outline-none">
              {title}
            </h2>
            {count && <span className="text-fg-muted text-sm">{count}</span>}
          </div>
          {section === 'users' && directory && (
            <div className="ml-auto flex items-center gap-2 max-lg:w-full">
              <label className="bg-canvas-muted focus-within:ring-focus flex h-9 w-72 min-w-0 items-center gap-2 rounded-md px-3 focus-within:ring-2 max-lg:w-auto max-lg:flex-1">
                <Search size={16} className="text-fg-muted flex-none" />
                <input
                  type="search"
                  className="min-w-0 flex-1 border-0 bg-transparent outline-none"
                  placeholder={t.adminSearchUsers}
                  aria-label={t.adminSearchUsers}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <button type="button" className="btn btn-primary flex-none" onClick={() => open({ kind: 'create-user' })}>
                <UserPlus size={16} />
                {t.adminAddUser}
              </button>
            </div>
          )}
          {section === 'groups' && directory && (
            <button
              type="button"
              className="btn btn-primary ml-auto flex-none"
              onClick={() => open({ kind: 'create-group' })}
            >
              <Plus size={16} />
              {t.adminAddGroup}
            </button>
          )}
          {section === 'domains' && domains && (
            <button
              type="button"
              className="btn btn-primary ml-auto flex-none"
              onClick={() => open({ kind: 'create-domain' })}
            >
              <Plus size={16} />
              {t.adminAddDomain}
            </button>
          )}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {section === 'domains' && domainList.isPending && (
            <p role="status" className="text-fg-muted p-6">
              {t.adminLoading}
            </p>
          )}
          {section === 'domains' && domainList.isError && !domains && (
            <div className="flex flex-col items-start gap-3 p-6" role="alert">
              <p>{domainList.error instanceof ForbiddenError ? t.adminForbidden : t.adminLoadFailed}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => domainList.refetch()}>
                {t.adminRetry}
              </button>
            </div>
          )}
          {section === 'domains' && domains && (
            <DomainTable
              admin={admin}
              domains={domains}
              onOpen={(id) => open({ kind: 'domain', id })}
              onDelete={(id) => setDeletingDomain(id)}
            />
          )}
          {section !== 'domains' && listing.isPending && (
            <p role="status" className="text-fg-muted p-6">
              {t.adminLoading}
            </p>
          )}
          {section !== 'domains' && listing.isError && !directory && (
            <div className="flex flex-col items-start gap-3 p-6" role="alert">
              <p>{forbidden ? t.adminForbidden : t.adminLoadFailed}</p>
              {!forbidden && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => listing.refetch()}>
                  {t.adminRetry}
                </button>
              )}
            </div>
          )}
          {directory && section === 'users' && (
            <UserTable directory={directory} query={query} onOpen={(id) => open({ kind: 'user', id })} />
          )}
          {directory && section === 'groups' && (
            <GroupTable
              directory={directory}
              onOpen={(id) => open({ kind: 'group', id })}
              onDelete={(id) => setDeleting(id)}
            />
          )}
        </div>
      </main>

      {domains && dialog?.kind === 'create-domain' && (
        <CreateDomainDialog admin={admin} domains={domains} onCreated={setAdded} onClose={closeDialog} />
      )}
      {domains && dialog?.kind === 'domain' && (
        <OpenDomain domains={domains} id={dialog.id}>
          {(domain) => (
            <DomainDialog
              admin={admin}
              domain={domain}
              onDelete={() => {
                closeDialog();
                setDeletingDomain(domain.id);
              }}
              onClose={closeDialog}
            />
          )}
        </OpenDomain>
      )}
      {domains && deletingDomain && (
        <OpenDomain domains={domains} id={deletingDomain}>
          {(domain) => <DeleteDomainDialog admin={admin} domain={domain} onClose={() => setDeletingDomain(null)} />}
        </OpenDomain>
      )}
      {directory && dialog?.kind === 'create-user' && (
        <CreateUserDialog admin={admin} directory={directory} onClose={closeDialog} />
      )}
      {directory && dialog?.kind === 'create-group' && (
        <CreateGroupDialog admin={admin} directory={directory} onClose={closeDialog} />
      )}
      {directory && dialog?.kind === 'group' && (
        <OpenGroup directory={directory} id={dialog.id}>
          {(group) => (
            <GroupDialog
              admin={admin}
              directory={directory}
              group={group}
              onDelete={() => {
                closeDialog();
                setDeleting(group.id);
              }}
              onClose={closeDialog}
            />
          )}
        </OpenGroup>
      )}
      {directory && deleting && (
        <OpenGroup directory={directory} id={deleting}>
          {(group) => <DeleteGroupDialog admin={admin} group={group} onClose={() => setDeleting(null)} />}
        </OpenGroup>
      )}
      {directory && dialog?.kind === 'user' && (
        <OpenUser directory={directory} id={dialog.id}>
          {(user) => <UserDialog admin={admin} directory={directory} user={user} onClose={closeDialog} />}
        </OpenUser>
      )}
    </div>
  );
}

/** The domain a dialog is open on, as the list now has it; nothing once it is gone. */
function OpenDomain({
  domains,
  id,
  children,
}: {
  domains: AdminDomain[];
  id: string;
  children: (domain: AdminDomain) => ReactNode;
}) {
  const domain = domains.find((d) => d.id === id);
  return domain ? children(domain) : null;
}

/** The group a dialog is open on, as the directory now has it; nothing once it is gone. */
function OpenGroup({
  directory,
  id,
  children,
}: {
  directory: AdminDirectory;
  id: string;
  children: (group: AdminGroup) => ReactNode;
}) {
  const group = directory.groups.find((g) => g.id === id);
  return group ? children(group) : null;
}

/** The user a dialog is open on, as the directory now has them; nothing once they are gone. */
function OpenUser({
  directory,
  id,
  children,
}: {
  directory: AdminDirectory;
  id: string;
  children: (user: AdminUser) => ReactNode;
}) {
  const user = directory.users.find((u) => u.id === id);
  return user ? children(user) : null;
}

function SectionButton({
  active,
  count,
  onClick,
  children,
}: {
  active: boolean;
  count?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cx(
        'flex h-9 items-center gap-3 rounded-md px-3 text-left text-base transition-[background,color] max-lg:flex-1',
        active
          ? 'bg-sidebar-active font-semibold text-sidebar-fg-active'
          : 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active',
      )}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      {children}
      {count !== undefined && <span className="ml-auto text-xs font-semibold tabular-nums">{count}</span>}
    </button>
  );
}

const TABLE = 'w-full border-collapse text-left text-sm';
const HEAD = 'bg-canvas text-fg-muted sticky top-0 z-1 border-b border-line px-6 py-2.5 font-medium max-lg:px-4';
const CELL = 'border-b border-line px-6 py-3 align-middle max-lg:px-4';

function UserTable({
  directory,
  query,
  onOpen,
}: {
  directory: AdminDirectory;
  query: string;
  onOpen: (id: string) => void;
}) {
  const { t } = useI18n();
  const groupName = (id: string) => directory.groups.find((g) => g.id === id)?.name ?? id;
  const wanted = normalize(query.trim());
  const users = directory.users;
  const shown = wanted
    ? users.filter((u) =>
        normalize(`${fullName(u)} ${u.username} ${u.groups.map(groupName).join(' ')}`).includes(wanted),
      )
    : users;
  if (shown.length === 0) {
    return <p className="text-fg-muted p-6">{t.adminNoMatch(query.trim())}</p>;
  }
  return (
    <table className={TABLE}>
      <thead>
        <tr>
          <th scope="col" className={HEAD}>
            {t.adminName}
          </th>
          <th scope="col" className={cx(HEAD, 'max-md:hidden')}>
            {t.adminUsername}
          </th>
          <th scope="col" className={HEAD}>
            {t.adminGroups}
          </th>
          <th scope="col" className={cx(HEAD, 'max-lg:hidden')}>
            {t.adminStorage}
          </th>
          <th scope="col" className={HEAD}>
            {t.adminStatus}
          </th>
        </tr>
      </thead>
      <tbody>
        {shown.map((user) => (
          <tr key={user.id} className={cx(!user.enabled && 'text-fg-muted')}>
            <th scope="row" className={cx(CELL, 'font-normal')}>
              <span className="flex items-center gap-3">
                <Avatar contact={{ name: fullName(user), email: user.username }} size={32} />
                <span className="flex min-w-0 flex-col">
                  <button
                    type="button"
                    className="text-fg truncate text-left font-medium hover:underline"
                    aria-label={t.adminManage(fullName(user))}
                    onClick={() => onOpen(user.id)}
                  >
                    {fullName(user)}
                  </button>
                  <span className="text-fg-muted truncate text-xs md:hidden">{user.username}</span>
                </span>
              </span>
            </th>
            <td className={cx(CELL, 'text-fg-muted max-md:hidden')}>{user.username}</td>
            <td className={CELL}>
              {user.groups.length > 0 ? (
                <span className="flex flex-wrap gap-1">
                  {user.groups.map((group) => (
                    <span key={group} className="bg-canvas-muted rounded-full px-2 py-0.5 text-xs">
                      {groupName(group)}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="text-fg-muted">{t.adminNoGroup}</span>
              )}
            </td>
            <td className={cx(CELL, 'max-lg:hidden')}>
              <StorageUsage storage={user.storage} />
            </td>
            <td className={CELL}>
              <span
                className={cx(
                  'inline-flex h-5 items-center rounded-full px-2 text-xs font-medium',
                  user.enabled ? 'bg-accent-muted text-fg-accent' : 'bg-canvas-muted text-fg-muted',
                )}
              >
                {user.departure ? t.adminLeft : user.enabled ? t.adminActive : t.adminDisabled}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GroupTable({
  directory,
  onOpen,
  onDelete,
}: {
  directory: AdminDirectory;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <table className={TABLE}>
      <thead>
        <tr>
          <th scope="col" className={HEAD}>
            {t.adminName}
          </th>
          <th scope="col" className={cx(HEAD, 'max-md:hidden')}>
            {t.adminAddress}
          </th>
          <th scope="col" className={cx(HEAD, 'text-right')}>
            {t.adminMembers}
          </th>
          <th scope="col" className={cx(HEAD, 'max-sm:hidden')}>
            {t.adminStorage}
          </th>
          <th scope="col" className={cx(HEAD, 'w-px')}>
            <span className="sr-only">{t.adminActions}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {directory.groups.map((group) => (
          <tr key={group.id}>
            <th scope="row" className={cx(CELL, 'font-medium')}>
              <span className="flex min-w-0 flex-col">
                <button
                  type="button"
                  className="text-fg truncate text-left font-medium hover:underline"
                  aria-label={t.adminManage(group.name)}
                  onClick={() => onOpen(group.id)}
                >
                  {group.name}
                </button>
                <span className="text-fg-muted truncate text-xs font-normal md:hidden">
                  {group.address ?? t.adminNoAddress}
                </span>
              </span>
            </th>
            <td className={cx(CELL, 'text-fg-muted max-md:hidden')}>
              <span className="flex flex-col">
                <span>{group.address ?? <em>{t.adminNoAddress}</em>}</span>
                {group.aliases.length > 0 && <span className="text-xs">{t.adminAlsoAt(group.aliases.join(', '))}</span>}
              </span>
            </td>
            <td className={cx(CELL, 'text-right tabular-nums')}>{group.members}</td>
            <td className={cx(CELL, 'max-sm:hidden')}>
              <StorageUsage storage={group.storage} />
            </td>
            <td className={cx(CELL, 'py-1.5 text-right')}>
              <IconButton icon={Trash2} label={t.adminDeleteGroup(group.name)} onClick={() => onDelete(group.id)} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

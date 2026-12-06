import { ChevronsUpDown, ExternalLink, Inbox, LogOut, Monitor, Settings2, ShieldCheck, UserCog } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { DevicesLink } from '../account/DevicesLink';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { AccountDetails, Contact } from '../types';
import { Avatar } from './Avatar';
import { useOwnProfile } from './Profile';

interface Props {
  me: Contact;
  /** Read each time the panel opens, so storage is current. */
  loadDetails: () => Promise<AccountDetails>;
  /** Opens the organization's administration; offered to admins only. */
  onOpenAdmin: () => void;
  onSignOut: () => void;
  /** In a rail: the avatar alone, its name told by its tooltip. */
  compact?: boolean;
}

/** From this share of the storage used, the bar turns red. */
const STORAGE_WARNING = 0.9;

const ACTION =
  'flex min-h-10 w-full items-center gap-3 rounded-md px-3 py-1.5 text-left text-fg hover:bg-hover [&>svg]:flex-none [&>svg]:text-fg-muted';

/**
 * The signed-in person, at the bottom of the sidebar. Opens a panel (a
 * non-modal dialog: it holds information, not only actions) with their role,
 * shared mailboxes, storage, a link to manage the account, and sign-out.
 */
export function AccountMenu({ me, loadDetails, onOpenAdmin, onSignOut, compact }: Props) {
  const { t } = useI18n();
  const own = useOwnProfile();
  const contact = {
    ...me,
    name: [own?.profile?.firstName, own?.profile?.lastName].filter(Boolean).join(' ') || me.name,
    photo: own?.profile?.photo,
  };
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<AccountDetails | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    let current = true;
    loadDetails()
      .then((loaded) => current && setDetails(loaded))
      .catch((error) => console.warn('Account details unavailable', error));
    panelRef.current?.focus();
    // Clicking or tabbing anywhere else closes it.
    const onOutside = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    return () => {
      current = false;
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
    };
  }, [open, loadDetails]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !open) {
      return;
    }
    // Keep the global Escape shortcut (close the conversation) out of it.
    e.preventDefault();
    e.stopPropagation();
    close();
  };

  return (
    <div ref={rootRef} className="relative">
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t.account}
          aria-busy={details === null}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          className="bg-canvas text-fg ring-line motion-safe:animate-dialog-enter absolute bottom-[calc(100%+8px)] left-0 z-40 flex w-72 flex-col rounded-lg p-1 shadow-lg ring-1 outline-none max-lg:w-full"
        >
          <div className="flex gap-3 p-3">
            <Avatar contact={contact} size={40} />
            <div className="flex min-w-0 flex-col">
              <span className="truncate font-semibold">{contact.name}</span>
              <span className="text-fg-muted truncate text-sm" title={me.email}>
                {me.email}
              </span>
              {details?.admin && (
                <span
                  className="bg-accent-muted text-fg-accent mt-1.5 inline-flex h-5 w-fit items-center gap-1 rounded-full px-2 text-xs font-medium"
                  title={t.adminHint}
                >
                  <ShieldCheck size={12} strokeWidth={2.25} />
                  {t.admin}
                </span>
              )}
            </div>
          </div>

          {details?.storage && <Storage {...details.storage} />}

          {details && details.shared.length > 0 && (
            <section className="border-line flex flex-col gap-1 border-t px-3 py-3" aria-label={t.sharedMailboxes}>
              <h3 className="text-sm font-medium">{t.sharedMailboxes}</h3>
              <ul className="flex flex-col gap-1">
                {details.shared.map((address) => (
                  <li key={address} className="text-fg-muted flex min-w-0 items-center gap-2 text-sm">
                    <Inbox size={14} className="flex-none" />
                    <span className="truncate" title={address}>
                      {address}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="border-line flex flex-col border-t pt-1">
            {details?.admin && (
              <button
                type="button"
                className={ACTION}
                onClick={() => {
                  setOpen(false);
                  onOpenAdmin();
                }}
              >
                <Settings2 size={16} />
                <span className="flex min-w-0 flex-1 flex-col leading-[1.3]">
                  <span>{t.administration}</span>
                  <span className="text-fg-muted text-xs">{t.administrationHint}</span>
                </span>
              </button>
            )}
            {own && (
              <DevicesLink className={ACTION} onFollow={close}>
                <Monitor size={16} />
                {t.devices}
              </DevicesLink>
            )}
            {own && (
              <button
                type="button"
                className={ACTION}
                onClick={() => {
                  setOpen(false);
                  own.edit();
                }}
              >
                <UserCog size={16} />
                {t.editProfile}
              </button>
            )}
            {details?.manageUrl && (
              <a className={ACTION} href={details.manageUrl} target="_blank" rel="noreferrer">
                <UserCog size={16} />
                <span className="flex min-w-0 flex-1 flex-col leading-[1.3]">
                  <span>{t.manageAccountHint}</span>
                </span>
                <ExternalLink size={14} aria-hidden="true" />
                <span className="sr-only">{t.opensInNewTab}</span>
              </a>
            )}
            <button type="button" className={ACTION} onClick={onSignOut}>
              <LogOut size={16} />
              {t.signOut}
            </button>
          </div>
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        className={cx(
          'flex items-center gap-3 rounded-md text-left transition-[background] hover:bg-sidebar-hover',
          compact ? 'p-1' : 'w-full p-2',
          open && 'bg-sidebar-hover',
        )}
        title={compact ? `${contact.name} · ${me.email}` : undefined}
        aria-label={compact ? `${t.account} : ${contact.name}` : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onKeyDown={onKeyDown}
        onClick={() => setOpen((o) => !o)}
      >
        <Avatar contact={contact} size={32} />
        {!compact && (
          <>
            <span className="flex min-w-0 flex-1 flex-col leading-[1.3]">
              <span className="text-sidebar-fg-active truncate text-sm font-medium">{contact.name}</span>
              <span className="text-sidebar-fg truncate text-xs">{me.email}</span>
            </span>
            <ChevronsUpDown size={16} className="text-sidebar-fg flex-none" />
          </>
        )}
      </button>
    </div>
  );
}

function Storage({ used, limit }: { used: number; limit: number }) {
  const { t, formatSize } = useI18n();
  const ratio = Math.min(used / limit, 1);
  const text = t.storageUsed(formatSize(used), formatSize(limit));
  return (
    <section className="border-line flex flex-col gap-2 border-t px-3 py-3" aria-label={t.storage}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{t.storage}</h3>
        <span className="text-fg-muted text-xs tabular-nums">{text}</span>
      </div>
      {/* The native meter for assistive technology; the bar is drawn, its styling differing between browsers. */}
      <meter className="sr-only" min={0} max={limit} value={used} aria-label={t.storage}>
        {text}
      </meter>
      <div className="bg-canvas-inset h-1.5 overflow-hidden rounded-full" aria-hidden="true">
        <div
          className={cx('h-full rounded-full', ratio >= STORAGE_WARNING ? 'bg-danger-emphasis' : 'bg-accent-emphasis')}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
    </section>
  );
}

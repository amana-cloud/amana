import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import type { AdminStorage } from '../types';
import { failureText, useChange } from './UserDialogs';

const GB = 1024 ** 3;
/** The limits offered; a limit set elsewhere is offered too. */
const PRESETS = [1, 2, 5, 10, 20, 50, 100].map((n) => n * GB);
/** From this share of the limit, the bar turns red. */
const WARNING = 0.9;

/** No mailbox yet says so, rather than a generic failure. */
const limitFailure = (t: Messages, error: unknown) =>
  error instanceof AdminError && error.refusal === 'missing' ? t.adminNoMailboxHint : failureText(t, error);

/** Used space, out of the limit when there is one, with a bar. */
export function StorageUsage({ storage, className }: { storage: AdminStorage | null; className?: string }) {
  const { t, formatSize } = useI18n();
  if (!storage) return <span className={cx('text-fg-muted', className)}>{t.adminNoMailbox}</span>;
  const { used, limit } = storage;
  if (limit === null) {
    return <span className={cx('text-fg-muted tabular-nums', className)}>{t.adminUsedNoLimit(formatSize(used))}</span>;
  }
  const ratio = Math.min(used / limit, 1);
  const text = t.storageUsed(formatSize(used), formatSize(limit));
  return (
    <span className={cx('flex min-w-28 flex-col gap-1', className)}>
      <span className="tabular-nums">{text}</span>
      <meter className="sr-only" min={0} max={limit} value={used}>
        {text}
      </meter>
      <span className="bg-canvas-inset h-1 overflow-hidden rounded-full" aria-hidden="true">
        <span
          className={cx('block h-full rounded-full', ratio >= WARNING ? 'bg-danger-emphasis' : 'bg-accent-emphasis')}
          style={{ width: `${ratio * 100}%` }}
        />
      </span>
    </span>
  );
}

/** Picks a mailbox's limit; applied at once, then read back from the mail server. */
export function LimitSelect({
  admin,
  id,
  name,
  storage,
  onChanged,
  className,
}: {
  admin: AdminApi;
  /** The user's or group's directory id. */
  id: string;
  name: string;
  storage: AdminStorage | null;
  onChanged: () => Promise<void>;
  className?: string;
}) {
  const { t, formatSize } = useI18n();
  const { busy, error, run } = useChange(limitFailure);
  const limit = storage?.limit ?? null;
  const options = limit === null || PRESETS.includes(limit) ? PRESETS : [...PRESETS, limit].sort((a, b) => a - b);

  const change = (value: string) =>
    run(async () => {
      await admin.setLimit(id, value === '' ? null : Number(value));
      await onChanged();
    });

  return (
    <span className={cx('flex flex-col gap-1', className)}>
      <select
        className="border-line-emphasis bg-canvas text-fg h-8 rounded-md border px-2 text-sm"
        aria-label={t.adminStorageLimitOf(name)}
        value={limit ?? ''}
        disabled={busy || !storage}
        title={storage ? undefined : t.adminNoMailboxHint}
        onChange={(e) => change(e.target.value)}
      >
        <option value="">{t.adminNoLimit}</option>
        {options.map((bytes) => (
          <option key={bytes} value={bytes}>
            {formatSize(bytes)}
          </option>
        ))}
      </select>
      {error && (
        <span role="alert" className="text-fg-danger text-xs">
          {error}
        </span>
      )}
    </span>
  );
}

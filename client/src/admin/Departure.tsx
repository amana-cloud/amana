import { type FormEvent, useId, useState } from 'react';
import { colleagueName } from '../components/DelegationEditor';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { AdminApi } from '../mail/source';
import type { AdminDirectory, AdminUser } from '../types';
import { useChange } from './queries';
import { Alert, fullName, SECTION, SECTION_TITLE } from './UserDialogs';

/** Retention choices, in days. */
const RETENTION = [30, 90, 180, 365];

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

function useDay() {
  const { lang } = useI18n();
  return (date: string) =>
    new Date(`${date}T00:00:00`).toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric' });
}

/** On a person's page: their departure, prepared, or as it stands. */
export function DepartureSection({
  admin,
  directory,
  user,
  onPrepare,
}: {
  admin: AdminApi;
  directory: AdminDirectory;
  user: AdminUser;
  onPrepare: () => void;
}) {
  const { t } = useI18n();
  const day = useDay();
  const cancel = useChange();
  const id = useId();
  const successor = user.departure?.successor && directory.users.find((u) => u.id === user.departure?.successor);
  return (
    <section className={SECTION} aria-labelledby={id}>
      <h3 id={id} className={SECTION_TITLE}>
        {t.adminDeparture}
      </h3>
      {user.departure ? (
        <>
          <p role="status" className="m-0 text-sm">
            {t.adminDepartureDone(day(user.departure.purgeOn))}
            {successor && ` ${t.adminDepartureSuccessor(fullName(successor))}`}
          </p>
          <div>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={cancel.busy}
              onClick={() => cancel.run(() => admin.cancelDeparture(user.id))}
            >
              {t.adminCancelDeparture}
            </button>
          </div>
          {cancel.error && <Alert>{cancel.error}</Alert>}
        </>
      ) : (
        <>
          <p className="text-fg-muted m-0 text-sm">{t.adminDepartureHint}</p>
          <div>
            <button type="button" className="btn btn-secondary text-fg-danger" onClick={onPrepare}>
              {t.adminPrepareDeparture}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/** What happens when a person leaves, chosen and confirmed in one go. */
export function DepartureDialog({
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
  const day = useDay();
  const { busy, error, run } = useChange();
  const name = fullName(user);
  const colleagues = directory.users.filter((u) => u.id !== user.id && u.enabled && !u.departure);
  const [successor, setSuccessor] = useState('');
  const [retention, setRetention] = useState(90);
  const successorAddress = (id: string) => {
    const colleague = directory.users.find((u) => u.id === id);
    return colleague ? `${colleague.username}@${directory.domain}` : null;
  };
  /** The reply follows the successor chosen, until the admin writes their own. */
  const [typed, setTyped] = useState<string | null>(null);
  const reply = typed ?? t.adminAutoReplyText(name, successor ? successorAddress(successor) : null);
  const [confirmed, setConfirmed] = useState(false);
  const purgeOn = inDays(retention);
  const id = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!confirmed) {
      return;
    }
    const done = await run(() =>
      admin.planDeparture(user.id, { purgeOn, successor: successor || null, autoReply: reply.trim() || null }),
    );
    if (done) {
      onClose();
    }
  };

  return (
    <Modal label={t.adminDepartureTitle(name)} onClose={onClose}>
      <ModalHeader title={t.adminDepartureTitle(name)} onClose={onClose} />
      <form className="flex min-h-0 flex-col gap-4 overflow-y-auto p-6 pt-3" onSubmit={submit}>
        <p className="text-fg-muted m-0 text-sm">{t.adminDepartureWarn}</p>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-successor`} className="text-sm font-medium">
            {t.adminSuccessor}
          </label>
          <select
            id={`${id}-successor`}
            className="border-line-emphasis bg-canvas text-fg h-[38px] rounded-md border px-2"
            value={successor}
            onChange={(e) => setSuccessor(e.target.value)}
          >
            <option value="">{t.adminNoSuccessor}</option>
            {colleagues.map((c) => (
              <option key={c.id} value={c.id}>
                {colleagueName(c)}
              </option>
            ))}
          </select>
          <span className="text-fg-muted text-xs">{t.adminSuccessorHint}</span>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-reply`} className="text-sm font-medium">
            {t.adminAutoReply}
          </label>
          <textarea
            id={`${id}-reply`}
            className="border-line-emphasis bg-canvas text-fg min-h-28 rounded-md border px-3 py-2"
            maxLength={5000}
            value={reply}
            onChange={(e) => setTyped(e.target.value)}
          />
          <span className="text-fg-muted text-xs">{t.adminAutoReplyHint}</span>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-retention`} className="text-sm font-medium">
            {t.adminRetention}
          </label>
          <select
            id={`${id}-retention`}
            className="border-line-emphasis bg-canvas text-fg h-[38px] rounded-md border px-2"
            value={retention}
            onChange={(e) => setRetention(Number(e.target.value))}
          >
            {RETENTION.map((days) => (
              <option key={days} value={days}>
                {t.adminRetentionDays(days)}
              </option>
            ))}
          </select>
          <span className="text-fg-muted text-xs">{t.adminPurgeOn(day(inDays(retention + 1)))}</span>
        </div>
        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <input
            type="checkbox"
            className="accent-accent-emphasis mt-0.5 size-4 flex-none"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>{t.adminDepartureConfirm(day(purgeOn))}</span>
        </label>
        {error && <Alert>{error}</Alert>}
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="submit"
            className="btn bg-danger-emphasis text-canvas hover:opacity-90"
            disabled={busy || !confirmed}
          >
            {t.adminConfirmDeparture}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

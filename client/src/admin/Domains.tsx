import { Check, Copy, RefreshCw, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { DOMAIN } from '../addresses';
import { IconButton } from '../components/IconButton';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError } from '../mail/source';
import type { AdminDnsCheck, AdminDnsRecord, AdminDomain } from '../types';
import { failureText, useChange, useDnsCheck } from './queries';
import { Alert, Field, INPUT } from './UserDialogs';

const domainFailure = (t: Messages, error: unknown) => {
  if (!(error instanceof AdminError)) {
    return failureText(t, error);
  }
  if (error.refusal === 'taken') {
    return t.adminDomainTaken;
  }
  if (error.refusal === 'invalid') {
    return t.adminDomainInvalid;
  }
  if (error.refusal === 'in-use') {
    return t.adminDomainInUse;
  }
  if (error.refusal === 'primary') {
    return t.adminDomainPrimaryHint;
  }
  return failureText(t, error);
};

const STATUS_STYLE: Record<AdminDnsCheck['status'], string> = {
  published: 'bg-accent-muted text-fg-accent',
  different: 'bg-attention-muted text-fg-attention',
  missing: 'bg-danger-muted text-fg-danger',
  unknown: 'bg-canvas-muted text-fg-muted',
};

function statusLabel(t: Messages, status: AdminDnsCheck['status']) {
  return {
    published: t.adminDnsPublished,
    different: t.adminDnsDifferent,
    missing: t.adminDnsMissing,
    unknown: t.adminDnsUnknown,
  }[status];
}

function StatusBadge({ status }: { status: AdminDnsCheck['status'] }) {
  const { t } = useI18n();
  return (
    <span
      className={cx(
        'inline-flex h-5 items-center rounded-full px-2 text-xs font-medium whitespace-nowrap',
        STATUS_STYLE[status],
      )}
    >
      {statusLabel(t, status)}
    </span>
  );
}

/** How many essential records are out there, asked of the DNS. */
function DnsSummary({ admin, domain }: { admin: AdminApi; domain: AdminDomain }) {
  const { t } = useI18n();
  const check = useDnsCheck(admin, domain.id);
  const essential = domain.records.flatMap((record, i) => (record.essential ? [i] : []));
  if (check.isPending) {
    return <span className="text-fg-muted">{t.adminDnsChecking}</span>;
  }
  if (!check.data) {
    return <span className="text-fg-muted">{t.adminDnsLoadFailed}</span>;
  }
  const published = essential.filter((i) => check.data[i]?.status === 'published').length;
  return (
    <span className="flex items-center gap-2">
      <StatusBadge status={published === essential.length ? 'published' : published === 0 ? 'missing' : 'different'} />
      <span className="text-fg-muted">{t.adminDnsSummary(published, essential.length)}</span>
    </span>
  );
}

/** The order a mail domain is usually set up in: where mail goes, who may send, signatures, policy. */
function rank(record: AdminDnsRecord, domain: string): number {
  if (record.type === 'MX') {
    return 0;
  }
  // The domain's own SPF; the mail server's name has one too, for its greeting.
  if (record.value.startsWith('v=spf1')) {
    return record.name === domain ? 1 : 4;
  }
  if (record.value.startsWith('v=DKIM1')) {
    return 2;
  }
  if (record.value.startsWith('v=DMARC1')) {
    return 3;
  }
  return 5;
}

const TABLE = 'w-full border-collapse text-left text-sm';
const HEAD = 'bg-canvas text-fg-muted sticky top-0 z-1 border-b border-line px-6 py-2.5 font-medium max-lg:px-4';
const CELL = 'border-b border-line px-6 py-3 align-middle max-lg:px-4';

export function DomainTable({
  admin,
  domains,
  onOpen,
  onDelete,
}: {
  admin: AdminApi;
  domains: AdminDomain[];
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
          <th scope="col" className={HEAD}>
            {t.adminStatus}
          </th>
          <th scope="col" className={cx(HEAD, 'w-px')}>
            <span className="sr-only">{t.adminActions}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {domains.map((domain) => (
          <tr key={domain.id}>
            <th scope="row" className={cx(CELL, 'font-medium')}>
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  className="text-fg truncate text-left font-medium hover:underline"
                  aria-label={t.adminManage(domain.name)}
                  onClick={() => onOpen(domain.id)}
                >
                  {domain.name}
                </button>
                {domain.primary && (
                  <span className="bg-canvas-muted text-fg-muted rounded-full px-2 py-0.5 text-xs font-normal">
                    {t.adminPrimary}
                  </span>
                )}
              </span>
            </th>
            <td className={CELL}>
              <DnsSummary admin={admin} domain={domain} />
            </td>
            <td className={cx(CELL, 'py-1.5 text-right')}>
              {!domain.primary && (
                <IconButton
                  icon={Trash2}
                  label={t.adminDeleteDomain(domain.name)}
                  onClick={() => onDelete(domain.id)}
                />
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CopyValue({ value, name }: { value: string; name: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const label = copied ? t.adminCopied : t.adminCopyValue(name);
  return (
    <button
      type="button"
      className="icon-btn size-7 flex-none"
      aria-label={label}
      title={label}
      onClick={() =>
        navigator.clipboard.writeText(value).then(
          () => setCopied(true),
          (error) => console.warn('Copy failed', error),
        )
      }
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

function RecordList({
  records,
  checks,
}: {
  records: { record: AdminDnsRecord; check?: AdminDnsCheck }[];
  checks: boolean;
}) {
  const { t } = useI18n();
  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {records.map(({ record, check }) => (
        <li
          key={`${record.type} ${record.name} ${record.value}`}
          className="border-line flex flex-col gap-1.5 border-t py-3 first:border-t-0"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="bg-canvas-muted rounded px-1.5 py-0.5 font-mono text-xs font-semibold">{record.type}</span>
            <span className="min-w-0 font-mono text-sm break-all">{record.name}</span>
            <span className="ml-auto">
              {checks ? (
                check ? (
                  <StatusBadge status={check.status} />
                ) : (
                  <span className="text-fg-muted text-xs">{t.adminDnsChecking}</span>
                )
              ) : null}
            </span>
          </span>
          <span className="bg-canvas-muted flex items-start gap-2 rounded-md py-1.5 pr-1 pl-3">
            <code className="min-w-0 flex-1 py-0.5 font-mono text-xs break-all">{record.value}</code>
            <CopyValue value={record.value} name={record.name} />
          </span>
          {check?.status === 'different' && check.found && (
            <span className="text-fg-muted font-mono text-xs break-all">
              {t.adminDnsFound(check.found.join(' | '))}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** A domain's records, essential ones first, each with whether the DNS has it. */
export function DomainDialog({
  admin,
  domain,
  onDelete,
  onClose,
}: {
  admin: AdminApi;
  domain: AdminDomain;
  onDelete: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const check = useDnsCheck(admin, domain.id);
  const id = useId();
  const rows = domain.records.map((record, i) => ({ record, check: check.data?.[i] }));
  const essential = rows
    .filter((row) => row.record.essential)
    .sort((a, b) => rank(a.record, domain.name) - rank(b.record, domain.name));
  const optional = rows.filter((row) => !row.record.essential);
  return (
    <Modal label={t.adminManage(domain.name)} onClose={onClose} className="w-[min(760px,calc(100vw-32px))]">
      <ModalHeader title={domain.name} onClose={onClose} />
      <div className="min-h-0 overflow-y-auto">
        <div className="flex flex-wrap items-start gap-3 px-6 pt-1 pb-4">
          <p className="text-fg-muted m-0 min-w-0 flex-1 basis-80 text-sm">{t.adminDnsHelp}</p>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={check.isFetching}
            onClick={() => check.refetch()}
          >
            <RefreshCw size={14} className={cx(check.isFetching && 'motion-safe:animate-spin')} />
            {check.isFetching ? t.adminDnsChecking : t.adminDnsRecheck}
          </button>
        </div>
        {check.isError && (
          <div className="px-6 pb-3">
            <Alert>{t.adminDnsLoadFailed}</Alert>
          </div>
        )}
        <section className="border-line border-t px-6 py-4" aria-labelledby={`${id}-essential`}>
          <h3 id={`${id}-essential`} className="m-0 text-sm font-semibold">
            {t.adminDnsEssential}
          </h3>
          <p className="text-fg-muted m-0 mt-1 text-sm">{t.adminDnsEssentialHint}</p>
          <RecordList records={essential} checks={!check.isError} />
        </section>
        {optional.length > 0 && (
          <details className="border-line group border-t px-6 py-4">
            <summary className="cursor-pointer text-sm font-semibold">{t.adminDnsOptional(optional.length)}</summary>
            <p className="text-fg-muted m-0 mt-1 text-sm">{t.adminDnsOptionalHint}</p>
            <RecordList records={optional} checks={!check.isError} />
          </details>
        )}
      </div>
      <footer className="border-line flex items-center justify-between gap-2 border-t px-6 py-3">
        {domain.primary ? (
          <span className="text-fg-muted text-sm">{t.adminDomainPrimaryHint}</span>
        ) : (
          <button type="button" className="btn btn-secondary text-fg-danger" onClick={onDelete}>
            <Trash2 size={16} />
            {t.adminDeleteDomainShort}
          </button>
        )}
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          {t.adminDone}
        </button>
      </footer>
    </Modal>
  );
}

export function CreateDomainDialog({
  admin,
  domains,
  onCreated,
  onClose,
}: {
  admin: AdminApi;
  domains: AdminDomain[];
  /** Opens the new domain, to publish its records. */
  onCreated: (name: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange(domainFailure);
  const [typed, setTyped] = useState('');
  const [tried, setTried] = useState(false);
  const name = typed.trim().replace(/\.$/, '').toLowerCase();
  const nameError =
    name === ''
      ? tried
        ? t.adminDomainInvalid
        : null
      : !DOMAIN.test(name)
        ? t.adminDomainInvalid
        : domains.some((d) => d.name === name)
          ? t.adminDomainTaken
          : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!name || nameError) {
      return;
    }
    if (await run(() => admin.createDomain(name))) {
      onCreated(name);
    }
  };

  return (
    <Modal label={t.adminAddDomain} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={t.adminAddDomain} onClose={onClose} />
      <form className="flex flex-col gap-4 p-6 pt-3" noValidate onSubmit={submit}>
        <Field label={t.adminDomainName} hint={t.adminDomainHint} error={nameError}>
          {(aria) => (
            <input
              {...aria}
              className={INPUT}
              value={typed}
              maxLength={253}
              placeholder="example.org"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              data-autofocus
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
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
    </Modal>
  );
}

export function DeleteDomainDialog({
  admin,
  domain,
  onClose,
}: {
  admin: AdminApi;
  domain: AdminDomain;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useChange(domainFailure);
  const title = t.adminDeleteDomain(domain.name);
  return (
    <Modal label={title} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <div className="flex flex-col gap-3 p-6 pt-3">
        <p className="text-fg-muted m-0 text-sm">{t.adminDeleteDomainHint}</p>
        {error && <Alert>{error}</Alert>}
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" data-autofocus onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn bg-danger-emphasis text-canvas hover:opacity-90"
            disabled={busy}
            onClick={async () => {
              if (await run(() => admin.deleteDomain(domain.id))) {
                onClose();
              }
            }}
          >
            {t.adminDelete}
          </button>
        </footer>
      </div>
    </Modal>
  );
}
